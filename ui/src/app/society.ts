/**
 * A society in the list view: its projects, and one card per mission — the
 * manager and the devs working in it (rfc-societes-multi-projets §5).
 *
 * Every `@for` here tracks by id. That is not a performance nicety — it is
 * what keeps the character elements alive across ticks, and with them their
 * running CSS animations. Track by index, or forget to track at all, and the
 * village stutters once a second.
 */
import { OpenFolderComponent } from './open-folder';
import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { CharacterComponent } from './character';
import { IconComponent } from './icon';
import { STATE_LABEL } from './society-panel';
import { missionTitle } from './pixel/layout';
import type { Manager, Renderable, Society, Subagent } from './protocol';

/**
 * Canonical form for comparing two paths.
 *
 * The case that reaches us is not ours to choose: `cwd` comes from whatever
 * shell started the session, so the same directory arrives as both
 * `C:\Users\…` and `c:\Users\…`. Grouped as raw strings those are two
 * different worktrees, which is exactly how `feature/recurrent2` appeared
 * twice — five agents under one card, two under another.
 *
 * Separators are unified too, and lowercasing is applied only to paths that
 * look like Windows drive paths, so a POSIX path keeps its case.
 */
export function pathKey(p: string | null | undefined): string {
  if (!p) return '';
  const norm = String(p).replace(/[\\/]+/g, '\\').replace(/\\+$/, '');
  return /^[a-z]:/i.test(norm) ? norm.toLowerCase() : norm;
}

/** One mission: a branch, a directory, and the team working in it. */
interface Worktree {
  title: string;
  key: string;
  path: string | null;
  branch: string;
  managers: Manager[];
  agentCount: number;
  blocked: boolean;
  /** The whole mission has finished: the user's turn. */
  done: boolean;
  /** The mission's id, when the members belong to one. */
  missionId: string | null;
}

/** A manager has no name of its own; it is known by what it was asked to do. */
export function managerAsRenderable(m: Manager): Renderable {
  return {
    id: m.id,
    name:
      m.role === 'dev'
        ? `dev ${m.projectName ?? m.folder ?? ''}`.trim()
        : (m.title ?? m.mission ?? m.sessionId.slice(0, 8)),
    state: m.state,
    action: m.action,
    color: m.color,
    blocker: m.blocker,
    model: m.model,
  };
}

export function subagentAsRenderable(a: Subagent): Renderable {
  return {
    id: a.id,
    name: a.name,
    state: a.state,
    action: a.action,
    color: a.color,
    blocker: a.blocker,
    agentType: a.agentType,
    model: a.model,
    description: a.description,
  };
}

@Component({
  selector: 'app-society',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CharacterComponent, IconComponent, OpenFolderComponent],
  host: {
    class: 'society',
    '[class.has-blocked]': 'hasBlocked()',
  },
  template: `
    <header class="ls-head">
      <div class="ls-id">
        <h2>{{ society().name }}</h2>
        <div class="ls-projects">
          @for (p of society().projects; track p.id) {
            <span class="ls-project" [title]="p.repoPath"><app-icon name="building" [size]="12" />{{ p.name }}</span>
          } @empty {
            <span class="ls-dim">aucun projet</span>
          }
        </div>
      </div>
      <span class="ls-stat"><b>{{ worktrees().length }}</b> mission{{ worktrees().length > 1 ? 's' : '' }}</span>
      <span class="ls-stat"><b>{{ society().managers.length }}</b> agent{{ society().managers.length > 1 ? 's' : '' }}</span>
      <button class="ls-btn primary" type="button" [class.on]="hiring()" [disabled]="!society().projects.length" (click)="toggleHire()">
        <app-icon name="plus" [size]="14" /> Nouvelle mission
      </button>
      <button class="ls-icon" type="button" title="Retirer la société du village" (click)="remove.emit()">
        <app-icon name="close" [size]="14" />
      </button>
    </header>

    @if (hiring()) {
      <form class="ls-hire" (submit)="submitHire($event)">
        <input
          #missionInput
          type="text"
          autocomplete="off"
          placeholder="Quelle mission ? ex. « Ajouter la connexion Google »"
          [disabled]="busy()"
        />
        <div class="ls-hire-row">
          <span class="ls-label">Projets</span>
          @for (p of society().projects; track p.id) {
            <button type="button" class="ls-toggle" [class.on]="chosenProjects().has(p.id)" (click)="toggleProject(p.id)">
              {{ p.name }}
            </button>
          }
        </div>
        <!-- Copied into the workspace before the session starts, or the
             manager boots without ever seeing them. -->
        @if (agents().length) {
          <div class="ls-hire-row">
            <span class="ls-label">Sous-agents</span>
            @for (a of agents(); track a) {
              <button type="button" class="ls-toggle" [class.on]="chosen().has(a)" (click)="toggleAgent(a)">{{ a }}</button>
            }
          </div>
        }
        <div class="ls-hire-row end">
          <button type="button" class="ls-btn" (click)="hiring.set(false)">Annuler</button>
          <button type="submit" class="ls-btn primary" [disabled]="busy() || !chosenProjects().size">
            {{ busy() ? 'Préparation…' : 'Lancer la mission' }}
          </button>
        </div>
      </form>
    }

    <div class="ls-missions">
      @for (w of worktrees(); track w.key) {
        <article class="ls-mission" [class.has-blocked]="w.blocked" [class.is-done]="w.done && !w.blocked">
          <header>
            @if (w.done && !w.blocked) {
              <span class="mission-done-badge" title="Tout le monde a fini : à toi de relire et de livrer">✓ Fini · à toi</span>
            }
            <h3 [title]="w.title">{{ w.title || 'Mission sans titre' }}</h3>
            <span class="ls-branch" [title]="w.path ?? ''"><app-icon name="branch" [size]="12" />{{ w.branch }}</span>
            @if (w.missionId) {
              <app-open-folder [missionId]="w.missionId" [path]="w.path" />
            }
          </header>

          <ul class="ls-members">
            @for (m of w.managers; track m.id) {
              <li class="ls-member" [class.clickable]="m.driveable" [attr.data-state]="m.state" (click)="m.driveable && managerClick.emit(m)">
                <app-character [agent]="renderManager(m)" [clickable]="m.driveable" />
                <div class="ls-who">
                  <span class="ls-name">
                    <span class="ls-role" [attr.data-role]="m.role">{{ m.role === 'dev' ? 'dev' : 'manager' }}</span>
                    {{ m.role === 'dev' ? (m.projectName ?? m.folder) : 'coordination' }}
                  </span>
                  <span class="ls-action" [title]="m.blocker?.label ?? m.action ?? ''">
                    {{ m.blocker?.label ?? m.action ?? m.lastText ?? '—' }}
                  </span>
                  @if (m.subagents.length) {
                    <span class="ls-subs">
                      @for (a of m.subagents; track a.id) {
                        <span class="ls-sub" [attr.data-state]="a.state" [title]="a.action ?? ''"><i></i>{{ a.name }}</span>
                      }
                    </span>
                  }
                </div>
                <span class="ls-state" [attr.data-state]="m.state"><i></i>{{ stateLabel(m.state) }}</span>
              </li>
            }
          </ul>
        </article>
      } @empty {
        <div class="ls-empty">
          <p>Aucune mission en cours.</p>
          @if (society().projects.length) {
            <button class="ls-btn primary" type="button" (click)="hiring.set(true)">
              <app-icon name="plus" [size]="14" /> Lancer une mission
            </button>
          } @else {
            <p class="ls-dim">Ajoute d’abord un projet avec « + Projet ».</p>
          }
        </div>
      }
    </div>
  `,
})
export class SocietyComponent {
  readonly society = input.required<Society>();
  /** Template names available to attach to a new manager. */
  readonly agents = input<string[]>([]);

  readonly remove = output<void>();
  readonly hire = output<{ mission: string; projectIds: string[]; agents: string[] }>();
  readonly managerClick = output<Manager>();

  readonly hiring = signal(false);
  readonly busy = signal(false);
  readonly chosen = signal<Set<string>>(new Set());
  readonly chosenProjects = signal<Set<string>>(new Set());

  readonly renderManager = managerAsRenderable;
  stateLabel = (state: string): string => STATE_LABEL[state] ?? state;
  readonly renderSubagent = subagentAsRenderable;

  /**
   * The worktree is the unit of parallel work, so it is the unit on screen.
   *
   * One repository, several isolated checkouts, each on its own branch with
   * its own manager and that manager's subagents. That is the whole point of
   * M5, and it was invisible: the interface rendered characters and the branch
   * they were working on appeared nowhere.
   *
   * Keyed on the canonical path, because the same directory in two casings —
   * `C:\…` and `c:\…` — split one branch into two cards.
   */
  readonly worktrees = computed(() => {
    const groups = new Map<string, Worktree>();
    const missions = new Map((this.society().missions ?? []).map((x) => [x.id, x]));

    // Managers first, so each card opens on whoever coordinates it.
    const members = [...this.society().managers].sort((a, b) =>
      a.role === b.role ? 0 : a.role === 'manager' ? -1 : 1,
    );
    for (const m of members) {
      // A mission is the unit of work now; the path is the fallback for a
      // member the daemon could not tie to one.
      const key = m.missionId || pathKey(m.worktreePath) || m.branch || m.id;
      let g = groups.get(key);
      if (!g) {
        const mission = missions.get(m.missionId);
        g = {
          key,
          title: (mission && missionTitle(mission)) || m.mission || '',
          path: mission?.dir ?? m.worktreePath,
          branch: m.branch ?? 'sans branche',
          managers: [],
          agentCount: 0,
          blocked: false,
          done: false,
          missionId: mission ? mission.id : null,
        };
        groups.set(key, g);
      }
      g.managers.push(m);
      g.agentCount += 1 + m.subagents.length;
      g.blocked ||= Boolean(m.blocker) || m.subagents.some((a) => a.blocker);
      g.done ||= Boolean(m.missionDone);
    }

    return [...groups.values()];
  });

  readonly meta = computed(() => {
    const s = this.society();
    const n = this.worktrees().length;
    const projects = (s.projects ?? []).map((p) => p.name).join(', ') || 'aucun projet';
    return `${projects} · ${n} mission${n > 1 ? 's' : ''}`;
  });

  readonly hasBlocked = computed(() =>
    this.society().managers.some((m) => m.blocker || m.subagents.some((a) => a.blocker)),
  );

  toggleHire(): void {
    this.hiring.update((v) => !v);
  }

  toggleProject(id: string): void {
    const next = new Set(this.chosenProjects());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.chosenProjects.set(next);
  }

  toggleAgent(name: string): void {
    const next = new Set(this.chosen());
    if (next.has(name)) next.delete(name);
    else next.add(name);
    this.chosen.set(next);
  }

  submitHire(event: Event): void {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const input = form.querySelector('input[type="text"]') as HTMLInputElement | null;
    const mission = input?.value.trim() ?? '';
    if (!mission || !this.chosenProjects().size) return;
    this.hire.emit({ mission, projectIds: [...this.chosenProjects()], agents: [...this.chosen()] });
    if (input) input.value = '';
    this.hiring.set(false);
    this.chosen.set(new Set());
    this.chosenProjects.set(new Set());
  }

  /** Let the parent report the outcome without owning this component's state. */
  setBusy(v: boolean): void {
    this.busy.set(v);
  }
}
