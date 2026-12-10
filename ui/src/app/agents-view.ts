/**
 * The subagent template library.
 *
 * A template is literally a `.claude/agents/*.md` file, so what this edits is
 * what Claude Code reads. Assigning one at hire time copies it into the
 * manager's workspace — a snapshot, so editing a template later never rewrites
 * the instructions an agent is already working under.
 */
import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import type { AgentListReply, AgentTemplate, Reply, Project } from './protocol';
import { VillageService } from './village.service';
import { IconComponent } from './icon';

const MODELS = ['', 'haiku', 'sonnet', 'opus'];
const COLORS = ['', 'blue', 'green', 'orange', 'purple', 'pink', 'cyan', 'red', 'yellow'];

const EMPTY: AgentTemplate = { name: '', description: '', model: 'sonnet', color: 'blue', body: '' };

@Component({
  selector: 'app-agents-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { class: 'agents-view' },
  template: `
    <aside class="ag-list">
      <header>
        <h2>Modèles</h2>
        <button class="ag-new" type="button" (click)="startNew()"><app-icon name="plus" [size]="13" /> Nouveau</button>
      </header>

      @if (!templates().length) {
        <p class="ag-note">Aucun modèle. Crées-en un, ou importe ceux d’un dépôt.</p>
      }
      @for (t of templates(); track t.name) {
        <button
          type="button"
          class="ag-item"
          [class.on]="editing()?.name === t.name && !isNew()"
          (click)="edit(t)"
        >
          <span class="ag-dot" [style.background]="dot(t.color)"></span>
          <span class="ag-item-body">
            <span class="ag-item-name">{{ t.name }}</span>
            <span class="ag-item-desc">{{ t.description || 'sans description' }}</span>
          </span>
        </button>
      }

      <!-- Most projects that use subagents already have good ones written. -->
      <section class="ag-import">
        <h3>Importer depuis un projet</h3>
        @if (!projects().length) {
          <p class="ag-note">Ajoute d’abord un projet.</p>
        }
        @for (p of projects(); track p.id) {
          <button type="button" class="ag-imp-soc" [title]="p.repoPath" (click)="discover(p)"><app-icon name="folder" [size]="13" />{{ p.name }}</button>
        }
        @if (discovered().length) {
          <p class="ag-note">{{ discoveredFrom() }} — {{ discovered().length }} trouvé(s) :</p>
          @for (d of discovered(); track d.name) {
            <label class="ag-imp-line">
              <input type="checkbox" [checked]="picked().has(d.name)" (change)="togglePick(d.name)" />
              <span>{{ d.name }}</span>
            </label>
          }
          <button type="button" class="ag-imp-go" [disabled]="!picked().size" (click)="doImport()">
            Importer {{ picked().size }} modèle(s)
          </button>
        }
      </section>
    </aside>

    <section class="ag-editor">
      @if (!editing()) {
        <div class="ag-empty">
          <span class="ag-empty-icon"><app-icon name="agents" [size]="28" /></span>
          <h3>Sous-agents</h3>
          <p>Un sous-agent est un spécialiste qu’un manager ou un dev peut appeler : relecteur, testeur, expert d’un domaine. Ses instructions sont un fichier <code>.claude/agents/*.md</code>.</p>
          <p class="ag-empty-hint">Choisis un modèle dans la liste, crées-en un, ou importe ceux d’un projet.</p>
          <button type="button" class="ag-empty-go" (click)="startNew()"><app-icon name="plus" [size]="14" /> Créer un modèle</button>
        </div>
      } @else {
        <form (submit)="save($event)">
          <div class="ag-row">
            <label>
              Nom
              <input
                name="name"
                [value]="editing()!.name"
                [readOnly]="!isNew()"
                placeholder="relecteur-senior"
                (input)="patch('name', $event)"
              />
            </label>
            <label>
              Modèle
              <select name="model" (change)="patch('model', $event)">
                @for (m of models; track m) {
                  <option [value]="m" [selected]="m === editing()!.model">{{ m || '(défaut)' }}</option>
                }
              </select>
            </label>
            <label>
              Couleur
              <select name="color" (change)="patch('color', $event)">
                @for (c of colors; track c) {
                  <option [value]="c" [selected]="c === editing()!.color">{{ c || '(défaut)' }}</option>
                }
              </select>
            </label>
          </div>

          <label class="ag-full">
            Description — c’est elle qui dit à un manager <em>quand</em> déléguer à cet agent
            <textarea
              name="description"
              rows="3"
              [value]="editing()!.description"
              (input)="patch('description', $event)"
            ></textarea>
          </label>

          <label class="ag-full ag-grow">
            Instructions
            <textarea
              name="body"
              [value]="editing()!.body"
              placeholder="Tu es un relecteur senior…"
              (input)="patch('body', $event)"
            ></textarea>
          </label>

          <footer class="ag-actions">
            <button type="submit" [disabled]="busy() || !editing()!.name">
              {{ busy() ? 'écriture…' : 'Enregistrer' }}
            </button>
            @if (!isNew()) {
              <button type="button" class="ag-del" (click)="remove()">Supprimer</button>
            }
            <span class="ag-msg" [class]="msgKind()">{{ msg() }}</span>
          </footer>
        </form>
      }
    </section>
  `,
})
export class AgentsViewComponent implements OnInit {
  private readonly village = inject(VillageService);

  readonly models = MODELS;
  readonly colors = COLORS;

  readonly templates = signal<AgentTemplate[]>([]);
  readonly editing = signal<AgentTemplate | null>(null);
  readonly isNew = signal(false);
  readonly busy = signal(false);
  readonly msg = signal('');
  readonly msgKind = signal<'ok' | 'err' | ''>('');

  readonly discovered = signal<AgentTemplate[]>([]);
  readonly discoveredFrom = signal('');
  readonly picked = signal<Set<string>>(new Set());
  private discoveredProject = '';

  /** Every project of every society: templates are read from a repository. */
  readonly projects = computed<Project[]>(() =>
    this.village.world().societies.flatMap((s) => s.projects ?? []),
  );

  ngOnInit(): void {
    void this.reload();
  }

  private async reload(): Promise<void> {
    const r = await this.village.send<AgentListReply>({ type: 'agent:list' });
    if (r.ok) this.templates.set(r.agents ?? []);
  }

  startNew(): void {
    this.editing.set({ ...EMPTY });
    this.isNew.set(true);
    this.say('', '');
  }

  edit(t: AgentTemplate): void {
    this.editing.set({ ...t });
    this.isNew.set(false);
    this.say('', '');
  }

  patch(field: keyof AgentTemplate, event: Event): void {
    const value = (event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value;
    const current = this.editing();
    if (current) this.editing.set({ ...current, [field]: value });
  }

  async save(event: Event): Promise<void> {
    event.preventDefault();
    const agent = this.editing();
    if (!agent) return;

    this.busy.set(true);
    const r = await this.village.send({ type: 'agent:save', agent });
    this.busy.set(false);

    if (!r.ok) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    this.say('enregistré', 'ok');
    this.isNew.set(false);
    await this.reload();
  }

  async remove(): Promise<void> {
    const agent = this.editing();
    if (!agent) return;
    if (!confirm(`Supprimer le modèle « ${agent.name} » ?\n\nLes managers déjà embauchés gardent leur copie.`))
      return;

    const r = await this.village.send({ type: 'agent:remove', name: agent.name });
    if (!r.ok) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    this.editing.set(null);
    await this.reload();
  }

  async discover(project: Project): Promise<void> {
    this.discoveredProject = project.id;
    this.discoveredFrom.set(project.name);
    this.picked.set(new Set());
    const r = await this.village.send<AgentListReply>({
      type: 'agent:discover',
      projectId: project.id,
    });
    this.discovered.set(r.ok ? (r.agents ?? []) : []);
    if (r.ok && !r.agents?.length) this.say('ce dépôt ne définit aucun sous-agent', '');
  }

  togglePick(name: string): void {
    const next = new Set(this.picked());
    if (next.has(name)) next.delete(name);
    else next.add(name);
    this.picked.set(next);
  }

  async doImport(): Promise<void> {
    const r = await this.village.send<Reply & { imported?: string[] }>({
      type: 'agent:import',
      projectId: this.discoveredProject,
      names: [...this.picked()],
    });
    if (!r.ok) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    this.say(`${r.imported?.length ?? 0} modèle(s) importé(s)`, 'ok');
    this.discovered.set([]);
    this.picked.set(new Set());
    await this.reload();
  }

  dot(color: string): string {
    const map: Record<string, string> = {
      blue: '#5b9dff',
      green: '#4ec98a',
      orange: '#f5a524',
      purple: '#a78bfa',
      pink: '#f472b6',
      cyan: '#3fc9d4',
      red: '#f4685f',
      yellow: '#e6c34a',
    };
    return map[color] ?? '#7d8798';
  }

  private say(text: string, kind: 'ok' | 'err' | ''): void {
    this.msg.set(text);
    this.msgKind.set(kind);
  }
}
