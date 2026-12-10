/**
 * My tickets, from Azure DevOps or Jira.
 *
 * Not connected: a small onboarding — pick the tracker, paste a token, and the
 * daemon checks it against the tracker before keeping it. Connected: what is
 * assigned to me and still open, on a board of three columns, each card a
 * link to the ticket itself.
 *
 * The token goes to the daemon once and never comes back: the page only ever
 * knows that a connection exists, and to whom.
 */
import { ChangeDetectionStrategy, Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { IconComponent } from './icon';
import type { Society, Ticket, TicketProvider, TicketStage } from './protocol';
import { TicketsService, missionHasTicket } from './tickets.service';

const COLUMNS: { stage: TicketStage; label: string }[] = [
  { stage: 'todo', label: 'À faire' },
  { stage: 'doing', label: 'En cours' },
  { stage: 'review', label: 'En revue' },
];

const PROVIDERS: Record<TicketProvider, { name: string; blurb: string }> = {
  azure: { name: 'Azure DevOps', blurb: 'Work items d’Azure Boards' },
  jira: { name: 'Jira', blurb: 'Issues de Jira Cloud ou Server' },
};

/** A colour per kind of ticket, the same on both trackers. */
export function typeColor(type: string): string {
  const t = type.toLowerCase();
  if (/bug|incident|défaut/.test(t)) return '#f4685f';
  if (/epic/.test(t)) return '#f4836f';
  if (/feature|fonction/.test(t)) return '#a78bfa';
  if (/task|tâche|sub/.test(t)) return '#e6c34a';
  if (/story|backlog|récit/.test(t)) return '#5b9dff';
  if (/issue/.test(t)) return '#3fc9d4';
  return '#7d8798';
}

/** "il y a 3 h", short enough for a card. */
export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'à l’instant';
  if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
  if (s < 86400) return `il y a ${Math.floor(s / 3600)} h`;
  if (s < 86400 * 30) return `il y a ${Math.floor(s / 86400)} j`;
  return new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}

@Component({
  selector: 'app-tickets-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { class: 'tk-view' },
  template: `
    @if (status() === null) {
      <div class="tk-loading"><span class="tk-spin"></span> Chargement…</div>
    } @else if (!status()!.connected) {
      <!-- ------------------------------------------------ onboarding -->
      <section class="tk-connect">
        <div class="tk-hero">
          <span class="tk-hero-icon"><app-icon name="ticket" [size]="26" /></span>
          <h2>Connecte ton outil de tickets</h2>
          <p>Les tickets qui te sont assignés s’affichent ici, à côté de tes agents.</p>
        </div>

        <div class="tk-providers" role="radiogroup" aria-label="Outil de tickets">
          @for (p of providerList; track p) {
            <button
              type="button"
              role="radio"
              class="tk-provider"
              [class.on]="provider() === p"
              [attr.aria-checked]="provider() === p"
              (click)="choose(p)"
            >
              <span class="tk-mark" [attr.data-p]="p">
                @if (p === 'azure') {
                  <svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 6.5 14.5 3 20 5v14l-5.5 2L4 17.5l10.5 1.6V6.6L7 8.4v7.8L4 17.5z" fill="currentColor"/></svg>
                } @else {
                  <svg viewBox="0 0 24 24" width="26" height="26"><path d="M12 2.5 21.5 12 12 21.5 2.5 12z M12 8l-4 4 4 4 4-4z" fill="currentColor" fill-rule="evenodd"/></svg>
                }
              </span>
              <span class="tk-provider-text">
                <b>{{ providers[p].name }}</b>
                <small>{{ providers[p].blurb }}</small>
              </span>
              <i class="tk-radio"></i>
            </button>
          }
        </div>

        @if (provider(); as p) {
          <form class="tk-form" (submit)="connect($event)">
            @if (p === 'azure') {
              <label>
                <span>Organisation</span>
                <input name="site" autocomplete="off" spellcheck="false" placeholder="mon-org  ou  https://dev.azure.com/mon-org"
                  [value]="site()" (input)="site.set(val($event))" />
              </label>
              <label>
                <span>Projet <em>facultatif</em></span>
                <input name="project" autocomplete="off" spellcheck="false" placeholder="Tous les projets"
                  [value]="project()" (input)="project.set(val($event))" />
              </label>
              <label>
                <span>Jeton d’accès personnel</span>
                <input name="token" type="password" autocomplete="off" placeholder="Colle ton PAT ici"
                  [value]="token()" (input)="token.set(val($event))" />
                <small class="tk-hint">
                  Crée-le dans <b>User settings › Personal access tokens</b>, avec le droit <b>Work Items › Read</b>.
                  <a [href]="azureTokenUrl()" target="_blank" rel="noopener">Ouvrir la page des jetons <app-icon name="external" [size]="11" /></a>
                </small>
              </label>
            } @else {
              <label>
                <span>Site Jira</span>
                <input name="site" autocomplete="off" spellcheck="false" placeholder="mon-equipe.atlassian.net"
                  [value]="site()" (input)="site.set(val($event))" />
              </label>
              <label>
                <span>Email du compte Atlassian</span>
                <input name="email" type="email" autocomplete="off" spellcheck="false" placeholder="moi@entreprise.com"
                  [value]="email()" (input)="email.set(val($event))" />
              </label>
              <label>
                <span>Jeton d’API</span>
                <input name="token" type="password" autocomplete="off" placeholder="Colle ton jeton ici"
                  [value]="token()" (input)="token.set(val($event))" />
                <small class="tk-hint">
                  Crée-le dans ton profil Atlassian, rubrique Sécurité.
                  <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noopener">Ouvrir la page des jetons <app-icon name="external" [size]="11" /></a>
                  <br />Jira Server ou Data Center : laisse l’email vide et colle un jeton d’accès personnel.
                </small>
              </label>
              <label>
                <span>Projet <em>facultatif</em></span>
                <input name="project" autocomplete="off" spellcheck="false" placeholder="Clé du projet, ex. APP"
                  [value]="project()" (input)="project.set(val($event))" />
              </label>
            }

            @if (error()) {
              <p class="tk-error" role="alert">{{ error() }}</p>
            }

            <button type="submit" class="tk-submit" [disabled]="busy() || !canConnect()">
              @if (busy()) { <span class="tk-spin"></span> Vérification… } @else { Se connecter }
            </button>
            <p class="tk-safe">
              <app-icon name="lock" [size]="12" />
              Le jeton reste sur cette machine, dans <code>~/.agent-village</code>, et ne sert qu’à lire tes tickets.
            </p>
          </form>
        }
      </section>
    } @else {
      <!-- ------------------------------------------------ the board -->
      <header class="tk-head">
        <div class="tk-title">
          <span class="tk-mark small" [attr.data-p]="status()!.provider"><app-icon name="ticket" [size]="15" /></span>
          <div>
            <h2>Mes tickets</h2>
            <p>
              {{ providers[status()!.provider!].name }} · {{ siteLabel() }}
              @if (status()!.project) { · {{ status()!.project }} }
              @if (status()!.user) { · {{ status()!.user }} }
            </p>
          </div>
        </div>
        <div class="tk-tools">
          <label class="tk-search">
            <app-icon name="search" [size]="13" />
            <input type="search" placeholder="Filtrer…" [value]="query()" (input)="query.set(val($event))" />
          </label>
          @if (projects().length > 1) {
            <select class="tk-select" (change)="projectFilter.set(val($event))" title="Projet">
              <option value="">Tous les projets</option>
              @for (p of projects(); track p) {
                <option [value]="p" [selected]="p === projectFilter()">{{ p }}</option>
              }
            </select>
          }
          @if (targets().length > 1) {
            <select class="tk-select" (change)="target.set(val($event))" title="La société qui reçoit les missions lancées d’ici">
              @for (s of targets(); track s.id) {
                <option [value]="s.id" [selected]="s.id === targetId()">Missions dans {{ s.name }}</option>
              }
            </select>
          }
          <button type="button" class="tk-btn" [disabled]="busy()" (click)="refresh()" [title]="fetchedLabel()">
            <app-icon name="refresh" [size]="13" [class.tk-turning]="busy()" /> Actualiser
          </button>
          <button type="button" class="tk-btn ghost" (click)="disconnect()">Se déconnecter</button>
        </div>
      </header>

      @if (error()) {
        <p class="tk-error tk-error-board" role="alert">{{ error() }}</p>
      }

      @if (!tickets().length && !busy() && !error()) {
        <div class="tk-empty">
          <span class="tk-hero-icon"><app-icon name="spark" [size]="22" /></span>
          <h3>Rien ne t’est assigné</h3>
          <p>Aucun ticket ouvert à ton nom{{ status()!.project ? ' dans ' + status()!.project : '' }}.</p>
        </div>
      } @else {
        <div class="tk-board">
          @for (col of board(); track col.stage) {
            <section class="tk-col" [attr.data-stage]="col.stage">
              <header><i></i>{{ col.label }}<span>{{ col.items.length }}</span></header>
              <div class="tk-cards">
                @for (t of col.items; track t.id) {
                  <article class="tk-card">
                    <a class="tk-card-link" [href]="t.url" target="_blank" rel="noopener" [title]="'Ouvrir ' + t.key">
                      <div class="tk-card-top">
                        <span class="tk-type" [style.--t]="color(t.type)">{{ t.type || 'Ticket' }}</span>
                        <span class="tk-key">{{ t.key }}</span>
                        <app-icon class="tk-open" name="external" [size]="12" />
                      </div>
                      <p class="tk-card-title">{{ t.title }}</p>
                    </a>
                    <div class="tk-card-meta">
                      <span class="tk-state">{{ t.state }}</span>
                      @if (t.priority) { <span class="tk-prio" [attr.data-p]="prio(t.priority)">{{ prioLabel(t.priority) }}</span> }
                      @if (t.sprint) { <span class="tk-sprint">{{ t.sprint }}</span> }
                      <span class="tk-when">{{ when(t.updated) }}</span>
                    </div>
                    <div class="tk-card-foot">
                      @if (showProject()) { <span class="tk-proj">{{ t.project }}</span> }
                      @if (missionIn(t); as soc) {
                        <span class="tk-inmission" [title]="'Une mission de ' + soc + ' part de ce ticket'"><i></i>en mission</span>
                      } @else if (targets().length) {
                        <button type="button" class="tk-launch" (click)="launch(t)">
                          <app-icon name="team" [size]="12" /> Lancer une mission
                        </button>
                      }
                    </div>
                  </article>
                } @empty {
                  <p class="tk-none">Rien ici</p>
                }
              </div>
            </section>
          }
        </div>
      }
    }
  `,
})
export class TicketsViewComponent implements OnInit {
  private readonly svc = inject(TicketsService);

  /** Where a mission launched from a card goes. */
  readonly societies = input<Society[]>([]);
  readonly target = signal('');
  /** Societies a mission can be started in: managed, with a project. */
  readonly targets = computed(() => this.societies().filter((s) => s.managed && s.projects.length));
  readonly targetId = computed(() => {
    const list = this.targets();
    return list.find((s) => s.id === this.target())?.id ?? list[0]?.id ?? '';
  });

  readonly providers = PROVIDERS;
  readonly providerList: TicketProvider[] = ['azure', 'jira'];

  readonly status = this.svc.status;
  readonly tickets = this.svc.tickets;
  readonly busy = this.svc.busy;
  readonly error = this.svc.error;
  readonly fetchedAt = this.svc.fetchedAt;

  // The connection form.
  readonly provider = signal<TicketProvider | null>(null);
  readonly site = signal('');
  readonly project = signal('');
  readonly email = signal('');
  readonly token = signal('');

  // The board's filters.
  readonly query = signal('');
  readonly projectFilter = signal('');

  readonly canConnect = computed(() => Boolean(this.site().trim() && this.token().trim()));

  readonly azureTokenUrl = computed(() => {
    const org = this.site().trim().replace(/^https?:\/\/dev\.azure\.com\//, '').split('/')[0];
    return org && !org.includes('.') && !org.includes(':')
      ? `https://dev.azure.com/${encodeURIComponent(org)}/_usersSettings/tokens`
      : 'https://aex.dev.azure.com/me';
  });

  readonly siteLabel = computed(() => (this.status()?.site ?? '').replace(/^https?:\/\//, ''));

  readonly projects = computed(() => [...new Set(this.tickets().map((t) => t.project).filter(Boolean))].sort());
  readonly showProject = computed(() => this.projects().length > 1 && !this.projectFilter());

  readonly board = computed(() => {
    const q = this.query().trim().toLowerCase();
    const proj = this.projectFilter();
    const shown = this.tickets().filter(
      (t) =>
        (!proj || t.project === proj) &&
        (!q || `${t.key} ${t.title} ${t.type} ${t.state} ${t.project}`.toLowerCase().includes(q)),
    );
    return COLUMNS.map((c) => ({ ...c, items: shown.filter((t) => t.stage === c.stage) }));
  });

  readonly fetchedLabel = computed(() => {
    const at = this.fetchedAt();
    return at ? `Mis à jour ${ago(new Date(at).toISOString())}` : '';
  });

  ngOnInit(): void {
    void this.svc.ensure();
  }

  /** The society whose mission already started from this ticket, if any. */
  missionIn(t: Ticket): string | null {
    return this.societies().find((s) => s.missions.some((m) => missionHasTicket(m, t)))?.name ?? null;
  }

  /** Off to the village: the society's panel opens its mission form on this ticket. */
  launch(t: Ticket): void {
    const id = this.targetId();
    if (id) this.svc.startMission(id, t);
  }

  val(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }
  color(type: string): string {
    return typeColor(type);
  }
  when(iso: string | null): string {
    return ago(iso);
  }
  /** Azure numbers its priorities (P1), Jira names them (High). */
  prioLabel(p: string): string {
    return /^\d+$/.test(p) ? `P${p}` : p;
  }
  /** High, medium or low, whatever the tracker calls them. */
  prio(p: string): string {
    const v = p.toLowerCase();
    if (/^(1|highest|high|critical|blocker|urgent)/.test(v)) return 'high';
    if (/^(2|medium|normal)/.test(v)) return 'mid';
    return 'low';
  }

  choose(p: TicketProvider): void {
    if (this.provider() === p) return;
    this.provider.set(p);
    this.error.set('');
    this.site.set('');
    this.project.set('');
    this.email.set('');
    this.token.set('');
  }

  async connect(e: Event): Promise<void> {
    e.preventDefault();
    const provider = this.provider();
    if (!provider || !this.canConnect()) return;
    const ok = await this.svc.connect({
      provider,
      site: this.site().trim(),
      project: this.project().trim(),
      email: this.email().trim(),
      token: this.token().trim(),
    });
    // The token is no longer needed here: the daemon keeps it.
    if (ok) this.token.set('');
  }

  refresh(): Promise<void> {
    return this.svc.refresh();
  }

  async disconnect(): Promise<void> {
    if (!confirm('Se déconnecter ? Le jeton sera effacé de cette machine.')) return;
    const was = this.status()?.provider ?? null;
    await this.svc.disconnect();
    this.provider.set(was);
  }
}
