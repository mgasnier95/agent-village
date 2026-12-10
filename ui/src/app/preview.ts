/**
 * "Lance le projet et montre-le moi."
 *
 * One button that starts the repository's own dev server — inside a manager's
 * worktree, so what opens is what THAT agent built — and turns into the link
 * as soon as the server says where it listens.
 *
 * WHY THE TAB IS NOT ALWAYS OPENED FOR YOU. A dev server takes seconds to
 * announce itself, and by the time it does, the click is long over: browsers
 * block `window.open` outside a user gesture, so an automatic tab is a coin
 * toss. It is attempted, and when it is refused the link stays on screen and
 * says so. A second click always opens, because that one IS a gesture.
 */
import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import type { Preview, PreviewReply } from './protocol';
import { VillageService } from './village.service';

@Component({
  selector: 'app-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'pv' },
  template: `
    @if (state() === 'running' && preview()?.url) {
      <button class="pv-open" type="button" [title]="openTitle()" (click)="open()">
        ▸ {{ short(preview()!.url!) }}
      </button>
      <button class="pv-x" type="button" title="arrêter le serveur" (click)="stop()">×</button>
    } @else if (state() === 'starting') {
      <button class="pv-btn" type="button" title="démarrage du serveur" (click)="stop()">
        démarrage… ✕
      </button>
    } @else if (state() === 'headless') {
      <!-- It runs. It is simply not a website, and pretending otherwise would
           hand out a link to a refused connection. -->
      <button
        class="pv-btn"
        type="button"
        title="le processus tourne, mais rien ne répond sur un port — beaucoup de scripts « dev » ne sont pas des serveurs web"
        (click)="stop()"
      >
        tourne, rien à ouvrir ✕
      </button>
      <button class="pv-btn" type="button" (click)="showLog.set(!showLog())">
        {{ showLog() ? 'masquer' : 'sortie' }}
      </button>
    } @else {
      <button class="pv-btn" type="button" [disabled]="busy()" [title]="hint()" (click)="start()">
        {{ busy() ? '…' : 'lancer le projet' }}
      </button>
    }

    @if (msg()) { <span class="pv-msg" [class.err]="err()">{{ msg() }}</span> }

    @if (showLog() && logLines().length) {
      <pre class="pv-log">{{ logLines().join('\n') }}</pre>
    }
  `,
})
export class PreviewComponent implements OnInit {
  /** Exactly one of the two: a manager previews its worktree, a project its repo. */
  readonly managerId = input<string | null>(null);
  readonly projectId = input<string | null>(null);

  private readonly village = inject(VillageService);

  readonly busy = signal(false);
  readonly msg = signal('');
  readonly err = signal(false);
  readonly showLog = signal(false);
  /** Set by a click, cleared once the tab has been offered. */
  private wantOpen = false;

  readonly key = computed(() => {
    const m = this.managerId();
    if (m) return m;
    const p = this.projectId();
    return p ? `proj:${p}` : '';
  });

  readonly preview = computed<Preview | null>(() => this.village.previews()[this.key()] ?? null);
  readonly state = computed(() => this.preview()?.state ?? 'idle');
  readonly logLines = computed(() => this.preview()?.output ?? []);

  readonly hint = computed(() =>
    this.managerId()
      ? 'démarre le projet dans le workspace de ce manager'
      : 'démarre le projet tel qu’il est dans le dépôt',
  );
  readonly openTitle = computed(() => {
    const p = this.preview();
    if (!p) return '';
    return p.guessed
      ? `${p.url} — le serveur n’a rien annoncé, c’est le port qu’on lui a donné`
      : `${p.url} — ${p.command}`;
  });

  constructor() {
    /*
     * The URL arrives on the stream, not from the call that started it. This
     * is where a click that asked for a tab finally gets one.
     */
    effect(() => {
      const p = this.preview();
      if (!p) return;
      if (p.state === 'running' && p.url && this.wantOpen) {
        this.wantOpen = false;
        if (!openTab(p.url)) {
          this.say('serveur prêt — clique le lien (le navigateur a bloqué l’ouverture)', false);
        } else {
          this.say('', false);
        }
      }
      if (p.state === 'headless' && this.wantOpen) {
        this.wantOpen = false;
        this.say('ça tourne, mais rien ne répond sur un port', false);
      }
      if (p.state === 'failed') {
        this.wantOpen = false;
        this.showLog.set(true);
        this.say(
          p.exitCode === null ? 'le serveur n’a pas démarré' : `arrêté (code ${p.exitCode})`,
          true,
        );
      }
    });
  }

  ngOnInit(): void {
    // A preview may already be running from before this panel was opened — or
    // before this page was reloaded.
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    if (!this.key()) return;
    const r = await this.village.send<PreviewReply>({ type: 'preview:status', ...this.target() });
    if (r.ok && r.preview) {
      const p = r.preview;
      this.village.previews.update((all) => ({ ...all, [p.id]: p }));
    }
  }

  private target(): { managerId?: string; projectId?: string } {
    const m = this.managerId();
    return m ? { managerId: m } : { projectId: this.projectId() ?? '' };
  }

  async start(): Promise<void> {
    this.busy.set(true);
    this.showLog.set(false);
    this.say('', false);
    this.wantOpen = true;

    const r = await this.village.send<PreviewReply>({ type: 'preview:start', ...this.target() });
    this.busy.set(false);

    if (!r.ok) {
      this.wantOpen = false;
      this.say(r.error ?? 'échec', true);
      return;
    }
    if (r.preview) {
      const p = r.preview;
      this.village.previews.update((all) => ({ ...all, [p.id]: p }));
    }
    // Already up: the click is still a gesture, so this tab is never blocked.
    if (r.already && r.preview?.url) {
      this.wantOpen = false;
      openTab(r.preview.url);
    }
  }

  open(): void {
    const url = this.preview()?.url;
    if (url) openTab(url);
  }

  async stop(): Promise<void> {
    this.wantOpen = false;
    await this.village.send({ type: 'preview:stop', ...this.target() });
    this.say('', false);
  }

  /** `http://127.0.0.1:5173/` reads better as `:5173`. */
  short(url: string): string {
    try {
      const u = new URL(url);
      return `:${u.port}${u.pathname === '/' ? '' : u.pathname}`;
    } catch {
      return url;
    }
  }

  private say(text: string, isError: boolean): void {
    this.msg.set(text);
    this.err.set(isError);
  }
}

/** Returns false when the browser refused the popup. */
function openTab(url: string): boolean {
  const w = window.open(url, '_blank', 'noopener');
  return Boolean(w);
}
