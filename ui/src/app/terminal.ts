/**
 * The real terminal (RFC §3.6).
 *
 * Clicking a character opens its actual session: full history, real keyboard.
 * This is the hard requirement from the PRD — answering a question, granting a
 * permission, or typing any command must be possible without leaving the app.
 *
 * xterm.js is bundled from node_modules, never a CDN: transcripts and
 * repository contents do not leave the machine, and neither does a request
 * advertising that this daemon exists.
 *
 * xterm owns its own DOM and is driven imperatively — so it is created once in
 * `ngAfterViewInit` and torn down in `ngOnDestroy`. Angular never renders
 * inside `.term-host`.
 */
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  ElementRef,
  OnDestroy,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { IconComponent } from './icon';
import { DiffModalComponent } from './diff-modal';
import { DeliveryModalComponent } from './delivery-modal';
import { ManagerAgentsComponent } from './manager-agents';
import { OpenFolderComponent } from './open-folder';
import { PreviewComponent } from './preview';
import type { AttachReply, DismissReply, Manager } from './protocol';
import { VillageService } from './village.service';

const THEME = {
  background: '#0d1117',
  foreground: '#d7dee8',
  cursor: '#f5a524',
  selectionBackground: '#2a3a4d',
  black: '#0d1117',
  brightBlack: '#7d8798',
};

@Component({
  selector: 'app-terminal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [DiffModalComponent, DeliveryModalComponent, IconComponent, ManagerAgentsComponent, OpenFolderComponent, PreviewComponent],
  host: {
    class: 'term-panel',
    '[hidden]': '!current()',
    '[style.height.px]': 'height()',
  },
  template: `
    <!-- Drag to make the panel taller or shorter; double-click goes back to the default. -->
    <div
      class="term-split"
      title="tirer pour agrandir ou réduire · double-clic : taille normale"
      (pointerdown)="startResize($event)"
      (dblclick)="resetHeight()"
    ></div>
    <header>
      <!-- Which society this manager belongs to: the mission alone never said. -->
      @if (societyName()) {
        <span class="term-soc">{{ societyName() }}</span>
      }
      @if (roleLabel()) { <span class="term-role">{{ roleLabel() }}</span> }
      <span class="term-title">{{ title() }}</span>

      <!--
        Two terminals, one window. The left one is the agent — what you type
        goes to Claude. The right one is a shell in its worktree, for when the
        agent ends with "maintenant lance git push".
      -->
      <span class="term-tabs">
        <button type="button" [class.on]="mode() === 'agent'" (click)="show('agent')">agent</button>
        <button type="button" [class.on]="mode() === 'shell'" (click)="show('shell')">shell</button>
      </span>

      <span class="term-live" [class.on]="live()">{{
        mode() === 'shell'
          ? (live() ? 'shell ouvert' : 'shell fermé')
          : (live() ? 'session vivante' : 'session terminée')
      }}</span>
      <!-- The diff says what changed; this says whether it still works. -->
      @if (current(); as id) {
        <app-preview [managerId]="id" />
        <!-- Its worktree is a normal folder: this is how you go and edit it. -->
        <app-open-folder [managerId]="id" [path]="path()" />
      }
      <button class="term-diff" type="button" title="ce que ce manager a changé" (click)="openDiff()">
        <app-icon name="diff" [size]="13" /> diff
      </button>
      <button
        class="term-agents"
        type="button"
        title="ses sous-agents et ses skills"
        (click)="toggleAgents()"
      >
        <app-icon name="team" [size]="13" /> équipe
      </button>
      <button class="term-dismiss" type="button" title="supprimer le workspace" (click)="dismiss()">
        <app-icon name="exit" [size]="13" /> congédier
      </button>
      <button class="term-stop" type="button" title="arrêter la session" (click)="stop()"><app-icon name="stop" [size]="12" /> stop</button>
      <button class="term-close" type="button" title="fermer (la session continue)" (click)="close()">
        <app-icon name="close" [size]="14" />
      </button>
    </header>
    <!--
      Dismissing a coordinating manager asks one more thing: its devs stay by
      default (rfc-societes-multi-projets §3.4), and taking them along is an
      explicit, unchecked choice.
    -->
    @if (confirming()) {
      <div class="term-confirm">
        <p>
          Congédier ce {{ isDev() ? 'dev' : 'manager' }} ?
          @if (closesMission()) {
            La mission se termine : ses worktrees seront supprimés, les branches restent dans les dépôts.
          } @else {
            Sa session s’arrête ; les worktrees de la mission restent.
          }
        </p>
        @if (devCount() > 0) {
          <label>
            <input type="checkbox" [checked]="withDevs()" (change)="withDevs.set(!withDevs())" />
            Renvoyer aussi les devs de la mission ({{ devCount() }})
          </label>
        }
        <button type="button" (click)="confirmDismiss()">Congédier</button>
        <button type="button" class="secondary" (click)="confirming.set(false)">Annuler</button>
      </div>
    }
    @if (showAgents() && current()) {
      <app-manager-agents [managerId]="current()!" (close)="showAgents.set(false)" />
    }
    <div class="term-host" #host></div>
    <footer class="term-hint">
      La session continue quand tu fermes — ce panneau n’est qu’une fenêtre.
      <!-- Selectable, because the usual next move is to paste it somewhere. -->
      @if (path(); as p) {
        <span class="term-path" title="le workspace de ce manager">{{ p }}</span>
      }
    </footer>

    @if (showDiff() && current()) {
      <app-diff-modal [managerId]="current()!" (close)="showDiff.set(false)" (finish)="deliver()" />
    }
    @if (showDelivery() && current()) {
      <app-delivery-modal [managerId]="current()!" (close)="showDelivery.set(false)" />
    }
  `,
})
export class TerminalComponent implements AfterViewInit, OnDestroy {
  private readonly village = inject(VillageService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly hostRef = viewChild.required<ElementRef<HTMLDivElement>>('host');

  readonly current = signal<string | null>(null);
  /** Read defensively: the panel exists before the first world arrives. */
  private readonly societies = computed(() => this.village.world()?.societies ?? []);
  /** The member on screen, refreshed from the world so its team stays current. */
  private readonly member = computed<Manager | null>(() => {
    const id = this.current();
    if (!id) return null;
    for (const s of this.societies()) {
      const m = s.managers.find((x) => x.id === id);
      if (m) return m;
    }
    return null;
  });
  readonly isDev = computed(() => this.member()?.role === 'dev');
  readonly roleLabel = computed(() => {
    const m = this.member();
    if (!m) return '';
    if (m.role === 'dev') return `dev ${m.projectName ?? m.folder ?? ''}`.trim();
    return m.projectId ? 'manager' : 'manager · coordonne';
  });
  /** The other members of its mission: what "with its devs" would take along. */
  private readonly teammates = computed<Manager[]>(() => {
    const m = this.member();
    if (!m) return [];
    return this.societies()
      .flatMap((s) => s.managers)
      .filter((x) => x.missionId === m.missionId && x.id !== m.id);
  });
  readonly devCount = computed(() =>
    this.member()?.role === 'manager' ? this.teammates().filter((x) => x.role === 'dev').length : 0,
  );
  readonly confirming = signal(false);
  readonly withDevs = signal(false);
  readonly closesMission = computed(() => !this.teammates().length || (this.withDevs() && this.devCount() === this.teammates().length));
  readonly title = signal('');
  readonly societyName = signal('');
  /** Where this manager actually works, on disk. */
  readonly path = signal<string | null>(null);

  /**
   * Which of the two terminals is on screen.
   *
   * One xterm serves both: switching resets it and replays the other one's
   * buffer, which the daemon keeps per PTY anyway. Two live xterms would cost
   * a second renderer to look at one of them.
   */
  readonly mode = signal<'agent' | 'shell'>('agent');
  /** The PTY this panel is talking to — the manager's, or its shell's. */
  readonly activeId = computed(() => {
    const id = this.current();
    if (!id) return null;
    return this.mode() === 'shell' ? `sh:${id}` : id;
  });
  readonly live = signal(false);
  /** The full-screen diff explorer, opened by the button in the header. */
  readonly showDiff = signal(false);
  /** Commit then pull request, opened from the diff explorer. */
  readonly showDelivery = signal(false);
  readonly showAgents = signal(false);

  /** Null means the stylesheet's default height. Remembered between visits. */
  readonly height = signal<number | null>(readHeight());

  private term: Terminal | null = null;
  private fit: FitAddon | null = null;
  private readonly onResize = () => {
    const h = this.height();
    if (h !== null) this.height.set(clampHeight(h));
    this.refit();
  };

  ngAfterViewInit(): void {
    const term = new Terminal({
      fontSize: 12.5,
      fontFamily: 'Cascadia Mono, Consolas, ui-monospace, monospace',
      theme: THEME,
      cursorBlink: true,
      scrollback: 5000,
      convertEol: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(this.hostRef().nativeElement);
    this.term = term;
    this.fit = fit;

    /*
     * Every keystroke goes straight to the PTY — one HTTP round trip per burst
     * over loopback is not something a human can perceive.
     *
     * To WHICHEVER terminal is on screen. Sending them to the manager either
     * way is how `git push` becomes a polite request to an agent instead of a
     * command.
     */
    term.onData((data) => {
      const id = this.activeId();
      if (id) void this.village.send({ type: 'pty:input', managerId: id, data });
    });

    this.village.pty$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(({ managerId, chunk }) => {
      if (managerId === this.activeId()) this.term?.write(chunk);
    });

    window.addEventListener('resize', this.onResize);
  }

  ngOnDestroy(): void {
    window.removeEventListener('resize', this.onResize);
    this.term?.dispose();
    this.term = null;
  }

  async open(manager: Manager, societyName = ''): Promise<void> {
    // A delivery belongs to the member it was opened for.
    if (this.current() !== manager.id) this.showDelivery.set(false);
    this.current.set(manager.id);
    this.title.set(manager.mission ?? manager.title ?? manager.id);
    this.societyName.set(societyName);
    this.path.set(manager.worktreePath);
    this.showDiff.set(false);
    this.showAgents.set(false);
    // Opening a manager always lands on the agent, never on whatever tab was
    // last used for someone else.
    this.mode.set('agent');
    await this.attach();
  }

  /**
   * Switch between the agent and the shell.
   *
   * The shell is started on first use rather than at hire time: most managers
   * never need one, and a PowerShell per manager sitting idle is a process per
   * manager sitting idle.
   */
  async show(mode: 'agent' | 'shell'): Promise<void> {
    const id = this.current();
    if (!id || this.mode() === mode) return;

    if (mode === 'shell') {
      const r = await this.village.send({ type: 'shell:open', managerId: id });
      if (!r.ok) {
        alert(r.error ?? 'shell impossible');
        return;
      }
    }
    this.mode.set(mode);
    await this.attach();
  }

  /** Draw whichever PTY is now selected, history included. */
  private async attach(): Promise<void> {
    const id = this.activeId();
    if (!id) return;
    this.term?.reset();

    const r = await this.village.send<AttachReply>({ type: 'pty:attach', managerId: id });
    // Replay the ring buffer in one go, so opening an hour later still shows
    // the history rather than an empty screen.
    if (r.buffer) this.term?.write(r.buffer);
    this.live.set(Boolean(r.live));
    this.refit();
    this.term?.focus();
  }

  // ------------------------------------------------------------- the panel's height
  startResize(ev: PointerEvent): void {
    ev.preventDefault();
    const startY = ev.clientY;
    const startH = (ev.currentTarget as HTMLElement).parentElement?.getBoundingClientRect().height ?? 0;
    let frame = 0;
    const move = (e: PointerEvent) => {
      // Dragging up makes the panel taller: it is pinned to the bottom.
      this.height.set(clampHeight(startH + startY - e.clientY));
      // Only the local fit while dragging; the PTY learns its size once, at the end.
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        try { this.fit?.fit(); } catch { /* mid-layout */ }
      });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('term-resizing');
      const h = this.height();
      if (h !== null) localStorage.setItem(HEIGHT_KEY, String(h));
      this.refit();
    };
    document.body.classList.add('term-resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  resetHeight(): void {
    this.height.set(null);
    localStorage.removeItem(HEIGHT_KEY);
    requestAnimationFrame(() => this.refit());
  }

  /** Closing detaches. It never kills: the daemon owns the session. */
  close(): void {
    this.current.set(null);
    this.showDiff.set(false);
    this.showDelivery.set(false);
  }

  private refit(): void {
    if (!this.current()) return;
    try {
      this.fit?.fit();
      // The size belongs to the terminal being shown, not to the manager.
      const id = this.activeId();
      if (id && this.term) {
        void this.village.send({
          type: 'pty:resize',
          managerId: id,
          cols: this.term.cols,
          rows: this.term.rows,
        });
      }
    } catch {
      /* the panel may be mid-layout */
    }
  }

  /** The explorer owns the reading; this only opens it. */
  openDiff(): void {
    if (this.current()) this.showDiff.set(true);
  }

  deliver(): void {
    this.showDiff.set(false);
    if (this.current()) this.showDelivery.set(true);
  }

  toggleAgents(): void {
    if (this.current()) this.showAgents.update((v) => !v);
  }

  stop(): void {
    const id = this.current();
    if (!id) return;
    if (!confirm('Arrêter cette session ?\n\nLe workspace et la branche sont conservés.')) return;
    void this.village.send({ type: 'manager:stop', managerId: id });
  }

  /**
   * The only destructive action in this panel, so the guard is explicit and
   * the confirmation carries the count of what would be lost.
   */
  dismiss(): void {
    if (!this.current()) return;
    // Unchecked every time: taking the devs along is never the default.
    this.withDevs.set(false);
    this.confirming.set(true);
  }

  async confirmDismiss(): Promise<void> {
    const id = this.current();
    if (!id) return;
    this.confirming.set(false);
    const withDevs = this.withDevs();

    let r = await this.village.send<DismissReply>({ type: 'manager:dismiss', managerId: id, withDevs });
    if (r.needsConfirm) {
      // One question for the whole mission, listing every project at stake.
      const what = r.details?.length
        ? r.details.join('\n')
        : r.reason === 'dirty'
          ? `${r.count} fichier(s) non commités`
          : `${r.count} commit(s) non fusionnés`;
      if (!confirm(`Seront définitivement perdus :\n${what}\n\nConfirmer ?`)) return;
      r = await this.village.send<DismissReply>({
        type: 'manager:dismiss',
        managerId: id,
        withDevs,
        force: true,
      });
    }
    if (!r.ok) {
      alert(r.error ?? 'échec');
      return;
    }
    this.close();
  }
}

const HEIGHT_KEY = 'av.termHeight';
const MIN_HEIGHT = 160;

/** Tall enough for a few lines, never so tall the header goes off screen. */
function clampHeight(px: number): number {
  const max = Math.max(MIN_HEIGHT, window.innerHeight - 40);
  return Math.min(max, Math.max(MIN_HEIGHT, Math.round(px)));
}

function readHeight(): number | null {
  const n = Number(localStorage.getItem(HEIGHT_KEY));
  return n > 0 ? clampHeight(n) : null;
}
