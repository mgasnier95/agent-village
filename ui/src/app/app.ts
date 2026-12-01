/**
 * The village.
 *
 * A window onto the daemon, nothing more: closing it stops nothing, and every
 * piece of state on screen is recomputed by the daemon from disk (RFC §3.1).
 */
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AgentsViewComponent } from './agents-view';
import { NotifyService } from './notify.service';
import type { ScreenSpot } from './pixel/layout';
import type { AddSocietyReply, AgentListReply, PickFolderReply, Manager, PreviewReply, Society } from './protocol';
import { SkillsViewComponent } from './skills-view';
import { SocietyComponent } from './society';
import { TerminalComponent } from './terminal';
import { SocietyPanelComponent } from './society-panel';
import { VillageCanvasComponent } from './village-canvas';
import { VillageService } from './village.service';

type NoticeKind = 'ok' | 'err' | 'busy' | '';

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AgentsViewComponent,
    SkillsViewComponent,
    SocietyComponent,
    SocietyPanelComponent,
    TerminalComponent,
    VillageCanvasComponent,
  ],
  template: `
    <header id="bar">
      <h1>Agent&nbsp;Village</h1>
      <div id="counts">
        @for (p of pills(); track p.label) {
          <span class="pill" [class.alarm]="p.alarm" [hidden]="p.hidden">
            <b>{{ p.n }}</b><span>{{ p.label }}</span>
          </span>
        }
      </div>
      @if (notify.canAsk()) {
        <button id="notify" type="button" (click)="notify.ask()">Activer les notifications</button>
      }
      <button id="add-toggle" type="button" [disabled]="broken()" (click)="toggleAdd()">
        + Société
      </button>
      <span id="link" title="état du flux" [class]="linkClass()">{{ linkLabel() }}</span>
    </header>

    @if (adding() || notice()) {
      <form id="add-form" (submit)="addSociety($event)">
        <input
          id="add-input"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="/chemin/vers/un/projet   ou   https://github.com/owner/repo.git"
          [disabled]="addBusy()"
        />
        <button type="button" class="secondary" [disabled]="addBusy()" (click)="pickFolder()">
          Parcourir…
        </button>
        <button type="submit" [disabled]="addBusy()">Ajouter</button>
        <span id="add-msg" [class]="noticeKind()">{{ notice() }}</span>
      </form>
    }

    <div id="shell">
      <nav id="sidebar">
        <button type="button" [class.on]="view() === 'village'" (click)="view.set('village')">
          <span class="sb-icon">🏘</span><span class="sb-label">Village</span>
        </button>
        <button type="button" [class.on]="view() === 'list'" (click)="view.set('list')">
          <span class="sb-icon">▤</span><span class="sb-label">Liste</span>
        </button>
        <button type="button" [class.on]="view() === 'agents'" (click)="view.set('agents')">
          <span class="sb-icon">👥</span><span class="sb-label">Sous-agents</span>
        </button>
        <button type="button" [class.on]="view() === 'skills'" (click)="view.set('skills')">
          <span class="sb-icon">📘</span><span class="sb-label">Skills</span>
        </button>
      </nav>

      @if (view() === 'agents') {
        <app-agents-view />
      } @else if (view() === 'skills') {
        <app-skills-view />
      } @else if (view() === 'village' && !broken()) {
        <!-- The map replaces the cards; the list view keeps the dense read. -->
        <app-village-canvas
          [societies]="societies()"
          [previews]="previews()"
          (managerClick)="onManagerClick($event)"
          (societyClick)="selected.set($event.id)"
          (screenClick)="onScreenClick($event)"
          (screenStop)="onScreenStop($event)"
        />
        @if (selectedSociety(); as s) {
          <app-society-panel
            [society]="s"
            (close)="selected.set(null)"
            (remove)="removeSociety(s); selected.set(null)"
            (hire)="hireManager(s, $event)"
          />
        }
      } @else {
        <main id="village">
      @if (link() === 'no-daemon') {
        <div class="authwall">
          <h2>Le daemon ne tourne pas</h2>
          <p>La page est bien servie, mais personne ne répond derrière l’API.</p>
          <p>Dans un autre terminal :</p>
          <pre>npm start</pre>
          <p class="dim">
            Le daemon détient tout l’état : sans lui la page ne peut rien afficher ni piloter.
          </p>
        </div>
      } @else if (link() === 'no-proxy') {
        <div class="authwall">
          <h2>Le serveur de développement n’a pas de proxy</h2>
          <p>
            Aucune route <code>/api</code> ne répond ici. <code>ng serve</code> ne lit
            <code>angular.json</code> qu’au démarrage, donc il faut le relancer pour qu’il prenne
            <code>proxy.conf.json</code>.
          </p>
          <p>Le plus simple reste d’éviter le serveur de dev :</p>
          <pre>npm run build:ui
npm start</pre>
        </div>
      } @else if (refused()) {
        <div class="authwall">
          <h2>Le daemon refuse cette page</h2>
          <p>
            Il n’y a pas de jeton à fournir : le daemon n’accepte que les requêtes venant de
            <code>127.0.0.1</code> ou <code>localhost</code>, et celle-ci arrive sous un autre nom.
          </p>
          <p>Ouvre plutôt :</p>
          <pre>node server.mjs url</pre>
        </div>
      } @else if (!societies().length) {
        <p class="empty">
          Aucune société. Ajoute un dépôt avec « + Société », puis embauche un manager : il
          travaillera dans son propre worktree.
        </p>
      } @else {
        @for (s of societies(); track s.id) {
          <app-society
            [society]="s"
            [agents]="s.agents ?? agentNames()"
            (remove)="removeSociety(s)"
            (hire)="hireManager(s, $event)"
            (managerClick)="onManagerClick($event)"
          />
        }
      }
        </main>
      }
    </div>

    <app-terminal />
  `,
})
export class App {
  private readonly village = inject(VillageService);
  protected readonly notify = inject(NotifyService);
  private readonly terminal = viewChild.required(TerminalComponent);

  readonly view = signal<'village' | 'list' | 'agents' | 'skills'>('village');

  /** Template names offered when hiring; loaded once, refreshed on view. */
  readonly agentNames = signal<string[]>([]);

  readonly adding = signal(false);
  readonly addBusy = signal(false);
  readonly notice = signal('');
  readonly noticeKind = signal<NoticeKind>('');

  readonly societies = computed<Society[]>(() => this.village.world().societies);
  /** Feeds the screens on the map: what is running, and where. */
  readonly previews = this.village.previews;

  /** Kept as an id, not an object: the world is replaced every tick. */
  readonly selected = signal<string | null>(null);
  readonly selectedSociety = computed(
    () => this.societies().find((s) => s.id === this.selected()) ?? null,
  );
  readonly link = this.village.link;
  readonly refused = computed(() => this.village.link() === 'refused');
  /** Any state where the page cannot act, so the controls go dead. */
  readonly broken = computed(() => ['refused', 'no-proxy', 'no-daemon'].includes(this.link()));

  readonly linkLabel = computed(() => {
    switch (this.village.link()) {
      case 'online':
        return 'en ligne';
      case 'retrying':
        return 'reconnexion…';
      case 'refused':
        return 'refusé';
      case 'no-proxy':
        return 'pas de proxy';
      case 'no-daemon':
        return 'daemon éteint';
      default:
        return 'hors ligne';
    }
  });
  readonly linkClass = computed(() => (this.village.link() === 'online' ? 'on' : ''));

  readonly pills = computed(() => {
    const c = this.village.world().counts;
    return [
      { label: 'au travail', n: c.working, alarm: false },
      { label: 'bloqués', n: c.blocked, alarm: true },
      { label: 'terminés', n: c.done, alarm: false },
      { label: 'inactifs', n: c.idle, alarm: false },
      { label: 'total', n: c.total, alarm: false },
    ].map((p) => ({
      ...p,
      alarm: p.alarm && p.n > 0,
      hidden: !p.n && p.label !== 'total',
    }));
  });

  constructor() {
    this.village.alert$.pipe(takeUntilDestroyed()).subscribe((a) => this.notify.notify(a));

    // What piled up while no page was open: one summary, not a burst of stale
    // notifications.
    this.village.backlog$.pipe(takeUntilDestroyed()).subscribe((waiting) => {
      const who = waiting
        .slice(0, 3)
        .map((w) => w.agent)
        .join(', ');
      this.say(
        waiting.length === 1
          ? `${who} t’attend`
          : `${waiting.length} agents t’attendent — ${who}${waiting.length > 3 ? '…' : ''}`,
        'err',
      );
      this.notify.beep(waiting[0]?.blocker.kind ?? 'question');
    });

    void this.village.start();
    void this.loadAgentNames();

    // Leaving the template library is the moment the hire form's list may be
    // out of date, so it is refreshed then rather than polled.
    effect(() => {
      if (this.view() === 'village') void this.loadAgentNames();
    });
  }

  toggleAdd(): void {
    this.adding.update((v) => !v);
    if (!this.adding()) this.say('', '');
  }

  async addSociety(event: Event): Promise<void> {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const input = form.querySelector('input');
    const target = input?.value.trim() ?? '';
    if (!target) {
      this.say('choisis un dossier (Parcourir…) ou colle un chemin / une URL', 'err');
      input?.focus();
      return;
    }

    this.addBusy.set(true);
    // A clone can take minutes; say so rather than looking frozen.
    this.say(target.includes('://') ? 'clonage en cours…' : 'lecture du dépôt…', 'busy');

    const r = await this.village.send<AddSocietyReply>({ type: 'society:add', target });
    this.addBusy.set(false);

    if (r.ok) {
      // Initialising a repository writes to the user's folder, so it is said
      // out loud rather than folded into a plain "ajouté".
      const what = r.cloned
        ? `cloné : ${r.name}`
        : r.initialised
          ? `dépôt git initialisé — ajouté : ${r.name}`
          : `ajouté : ${r.name}`;
      this.say(what, 'ok');
      if (input) input.value = '';
      setTimeout(() => {
        this.adding.set(false);
        this.say('', '');
      }, r.initialised ? 3200 : 1600);
    } else {
      this.say(r.error ?? 'échec', 'err');
    }
  }

  /** The browser cannot see absolute paths, so the daemon opens the system picker. */
  async pickFolder(): Promise<void> {
    this.addBusy.set(true);
    this.say('sélecteur de dossier ouvert…', 'busy');
    const r = await this.village.send<PickFolderReply>({ type: 'society:pick' });
    this.addBusy.set(false);
    if (!r.ok) {
      this.say(r.error ?? 'sélecteur indisponible', 'err');
      return;
    }
    if (r.cancelled || !r.path) {
      this.say('', '');
      return;
    }
    const input = document.getElementById('add-input') as HTMLInputElement | null;
    if (input) input.value = r.path;
    this.say('', '');
    // Picking a folder is the decision; asking for a second click adds nothing.
    input?.form?.requestSubmit();
  }

  async removeSociety(s: Society): Promise<void> {
    if (!confirm('Retirer cette société du village ?\n\nLe dépôt reste sur le disque.')) return;
    const r = await this.village.send({ type: 'society:remove', id: s.id });
    if (!r.ok) this.say(r.error ?? 'échec du retrait', 'err');
  }

  async hireManager(
    s: Society,
    req: { mission: string; agents: string[]; skills?: string[] },
  ): Promise<void> {
    const r = await this.village.send({
      type: 'manager:hire',
      societyId: s.id,
      mission: req.mission,
      agents: req.agents,
      /*
       * An absent list is not an empty one. The map panel always sends a set,
       * empty included, and that choice is respected; the list view has no
       * skill picker, so it falls back to what the society is assigned rather
       * than hiring a manager stripped of them.
       */
      skills: req.skills ?? s.skills ?? [],
    });
    if (!r.ok) this.say(r.error ?? 'échec de l’embauche', 'err');
  }

  /**
   * A screen on the map was clicked.
   *
   * Running: open it — the click is a real user gesture, so this tab is never
   * blocked. Otherwise: start it, and say what is happening, because the
   * server takes seconds to answer and a screen that stays dark for five of
   * them looks like a click that did nothing.
   */
  async onScreenClick(s: ScreenSpot): Promise<void> {
    const current = this.previews()[s.key];
    if (current?.state === 'running' && current.url) {
      window.open(current.url, '_blank', 'noopener');
      return;
    }
    if (current?.state === 'starting') {
      this.say('démarrage en cours…', 'busy');
      return;
    }
    if (current?.state === 'headless') {
      // It is running; there is simply nothing to open. Say so rather than
      // starting a second one beside it.
      this.say('ça tourne déjà, mais rien ne répond — clic droit pour l’éteindre', 'err');
      setTimeout(() => this.say('', ''), 5000);
      return;
    }

    const target = s.managerId ? { managerId: s.managerId } : { societyId: s.societyId ?? '' };
    this.say(`démarrage de ${s.label}…`, 'busy');
    const r = await this.village.send<PreviewReply>({ type: 'preview:start', ...target });
    if (!r.ok) {
      this.say(r.error ?? 'échec du démarrage', 'err');
      return;
    }
    if (r.preview) {
      const p = r.preview;
      this.village.previews.update((all) => ({ ...all, [p.id]: p }));
    }
    // Already up before this click: open it, since the gesture is still live.
    if (r.already && r.preview?.url) {
      window.open(r.preview.url, '_blank', 'noopener');
      this.say('', '');
      return;
    }
    this.say('le projet démarre — l’écran s’allume quand il répond', 'busy');
    setTimeout(() => this.say('', ''), 6000);
  }

  /** Right-click on a lit screen: stop that server, from the map. */
  async onScreenStop(s: ScreenSpot): Promise<void> {
    const target = s.managerId ? { managerId: s.managerId } : { societyId: s.societyId ?? '' };
    const r = await this.village.send({ type: 'preview:stop', ...target });
    if (!r.ok) {
      this.say(r.error ?? 'arrêt impossible', 'err');
      return;
    }
    this.say(`${s.label} : serveur éteint`, 'ok');
    setTimeout(() => this.say('', ''), 2500);
  }

  /** Kept fresh so a template created in the other view is offered here. */
  private async loadAgentNames(): Promise<void> {
    const r = await this.village.send<AgentListReply>({ type: 'agent:list' });
    if (r.ok) this.agentNames.set((r.agents ?? []).map((a) => a.name));
  }

  async onManagerClick(m: Manager): Promise<void> {
    /*
     * An orphan has no terminal to open: its process died with a previous
     * daemon. But its worktree, branch and transcript survived, so `--resume`
     * picks the conversation up exactly where it stopped.
     */
    if (m.state === 'orphan') {
      if (
        !confirm(
          `Réveiller « ${m.mission ?? m.title ?? m.id} » ?\n\nLa session reprend où elle s’était arrêtée.`,
        )
      )
        return;
      const r = await this.village.send({ type: 'manager:wake', managerId: m.id });
      if (!r.ok) alert(r.error ?? 'réveil impossible');
      return;
    }

    // The daemon owns no terminal for a session it did not spawn.
    if (!m.driveable) {
      this.say('session externe : lisible, mais non pilotable depuis l’app', 'err');
      setTimeout(() => this.say('', ''), 3000);
      return;
    }

    const society = this.societies().find((s) => s.managers.some((x) => x.id === m.id));
    void this.terminal().open(m, society?.name ?? '');
  }

  private say(text: string, kind: NoticeKind): void {
    this.notice.set(text);
    this.noticeKind.set(kind);
  }
}
