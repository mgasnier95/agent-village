/**
 * The skill library.
 *
 * The subagent library's twin, deliberately: same layout, same import flow,
 * same words. Two libraries that behave differently would be two things to
 * learn instead of one.
 *
 * What is genuinely different is that a skill is a DIRECTORY — a `SKILL.md`
 * plus whatever it bundles. This form edits the `SKILL.md` and nothing else,
 * so the bundled files are listed rather than hidden: a skill that ships
 * scripts must not look like a single text file you can rewrite freely.
 */
import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import type { Reply, SkillTemplate, SkillListReply, Project } from './protocol';
import { VillageService } from './village.service';
import { IconComponent } from './icon';

const EMPTY: SkillTemplate = { name: '', description: '', allowedTools: '', body: '' };

@Component({
  selector: 'app-skills-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { class: 'agents-view' },
  template: `
    <aside class="ag-list">
      <header>
        <h2>Skills</h2>
        <button class="ag-new" type="button" (click)="startNew()"><app-icon name="plus" [size]="13" /> Nouveau</button>
      </header>

      @if (!skills().length) {
        <p class="ag-note">Aucun skill. Crées-en un, ou importe ceux d’un dépôt.</p>
      }
      @for (s of skills(); track s.name) {
        <button
          type="button"
          class="ag-item"
          [class.on]="editing()?.name === s.name && !isNew()"
          (click)="edit(s)"
        >
          <span class="ag-dot ag-dot-skill"></span>
          <span class="ag-item-body">
            <span class="ag-item-name">{{ s.name }}</span>
            <span class="ag-item-desc">{{ s.description || 'sans description' }}</span>
          </span>
        </button>
      }

      <!-- Projects that use skills have usually written good ones already. -->
      <section class="ag-import">
        <h3>Importer mes skills Claude</h3>
        <button type="button" class="ag-imp-soc" title="~/.claude/skills" (click)="discoverUser()"><app-icon name="skills" [size]="13" />
          Mes skills (~/.claude/skills)
        </button>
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
            Importer {{ picked().size }} skill(s)
          </button>
        }
      </section>
    </aside>

    <section class="ag-editor">
      @if (!editing()) {
        <div class="ag-empty">
          <span class="ag-empty-icon"><app-icon name="skills" [size]="28" /></span>
          <h3>Skills</h3>
          <p>Un skill est une procédure réutilisable que Claude charge quand la tâche s’y prête. C’est un dossier <code>.claude/skills/&lt;nom&gt;/SKILL.md</code>.</p>
          <p class="ag-empty-hint">Choisis un skill dans la liste, crées-en un, ou importe ceux d’un projet.</p>
          <button type="button" class="ag-empty-go" (click)="startNew()"><app-icon name="plus" [size]="14" /> Créer un skill</button>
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
                placeholder="revue-de-securite"
                (input)="patch('name', $event)"
              />
            </label>
            <label class="ag-grow-field">
              Outils autorisés — vide = tous
              <input
                name="allowedTools"
                [value]="editing()!.allowedTools ?? ''"
                placeholder="Read, Grep, Bash(npm test:*)"
                (input)="patch('allowedTools', $event)"
              />
            </label>
          </div>

          <label class="ag-full">
            Description — c’est elle qui dit à Claude <em>quand</em> ouvrir ce skill
            <textarea
              name="description"
              rows="3"
              [value]="editing()!.description"
              (input)="patch('description', $event)"
            ></textarea>
          </label>

          <label class="ag-full ag-grow">
            Instructions (SKILL.md)
            <textarea
              name="body"
              [value]="editing()!.body ?? ''"
              placeholder="Comment procéder, étape par étape…"
              (input)="patch('body', $event)"
            ></textarea>
          </label>

          @if (bundled().length) {
            <p class="ag-bundle">
              <b>{{ bundled().length }} fichier(s) joint(s)</b> — copiés avec le skill, jamais
              modifiés ici : {{ bundled().join(', ') }}
            </p>
          }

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
export class SkillsViewComponent implements OnInit {
  private readonly village = inject(VillageService);

  readonly skills = signal<SkillTemplate[]>([]);
  readonly editing = signal<SkillTemplate | null>(null);
  readonly isNew = signal(false);
  readonly busy = signal(false);
  readonly msg = signal('');
  readonly msgKind = signal<'ok' | 'err' | ''>('');

  readonly discovered = signal<SkillTemplate[]>([]);
  readonly discoveredFrom = signal('');
  readonly picked = signal<Set<string>>(new Set());
  private discoveredProject = '';

  /** Every project of every society: templates are read from a repository. */
  readonly projects = computed<Project[]>(() =>
    this.village.world().societies.flatMap((s) => s.projects ?? []),
  );
  readonly bundled = computed(() => this.editing()?.files ?? []);

  ngOnInit(): void {
    void this.reload();
  }

  private async reload(): Promise<void> {
    const r = await this.village.send<SkillListReply>({ type: 'skill:list' });
    if (r.ok) this.skills.set(r.skills ?? []);
  }

  startNew(): void {
    this.editing.set({ ...EMPTY });
    this.isNew.set(true);
    this.say('', '');
  }

  edit(s: SkillTemplate): void {
    this.editing.set({ ...s });
    this.isNew.set(false);
    this.say('', '');
  }

  patch(field: keyof SkillTemplate, event: Event): void {
    const value = (event.target as HTMLInputElement | HTMLTextAreaElement).value;
    const current = this.editing();
    if (current) this.editing.set({ ...current, [field]: value });
  }

  async save(event: Event): Promise<void> {
    event.preventDefault();
    const skill = this.editing();
    if (!skill) return;

    this.busy.set(true);
    const r = await this.village.send({ type: 'skill:save', skill });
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
    const skill = this.editing();
    if (!skill) return;
    // A skill is a directory: say so, because deleting one takes its bundle.
    if (
      !confirm(
        `Supprimer le skill « ${skill.name} » ?\n\n` +
          `Le dossier et ses ${skill.files?.length ?? 0} fichier(s) joints partent avec lui. ` +
          `Les managers déjà embauchés gardent leur copie.`,
      )
    )
      return;

    const r = await this.village.send({ type: 'skill:remove', name: skill.name });
    if (!r.ok) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    this.editing.set(null);
    await this.reload();
  }

  /** The user's own skills, the ones every Claude Code session already has. */
  async discoverUser(): Promise<void> {
    this.discoveredProject = '';
    this.discoveredFrom.set('Mes skills');
    this.picked.set(new Set());
    const r = await this.village.send<SkillListReply>({ type: 'skill:discover', source: 'user' });
    this.discovered.set(r.ok ? (r.skills ?? []) : []);
    if (!r.ok) this.say(r.error ?? 'échec', 'err');
    else if (!r.skills?.length) this.say('aucun skill dans ~/.claude/skills', '');
  }

  async discover(project: Project): Promise<void> {
    this.discoveredProject = project.id;
    this.discoveredFrom.set(project.name);
    this.picked.set(new Set());
    const r = await this.village.send<SkillListReply>({
      type: 'skill:discover',
      projectId: project.id,
    });
    this.discovered.set(r.ok ? (r.skills ?? []) : []);
    if (r.ok && !r.skills?.length) this.say('ce dépôt ne définit aucun skill', '');
  }

  togglePick(name: string): void {
    const next = new Set(this.picked());
    if (next.has(name)) next.delete(name);
    else next.add(name);
    this.picked.set(next);
  }

  async doImport(): Promise<void> {
    const names = [...this.picked()];
    const r = await this.village.send<Reply & { imported?: string[] }>(
      this.discoveredProject
        ? { type: 'skill:import', projectId: this.discoveredProject, names }
        : { type: 'skill:import', source: 'user', names },
    );
    if (!r.ok) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    this.say(`${r.imported?.length ?? 0} skill(s) importé(s)`, 'ok');
    this.discovered.set([]);
    this.picked.set(new Set());
    await this.reload();
  }

  private say(text: string, kind: 'ok' | 'err' | ''): void {
    this.msg.set(text);
    this.msgKind.set(kind);
  }
}
