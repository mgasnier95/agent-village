/**
 * The procedure library: a whole page to write rules in.
 *
 * Laid out like the subagent and skill libraries — list on the left, editor
 * on the right — with the editor given the height: a procedure is a list of
 * rules, often long, and the settings card was too small to write one.
 * Societies and projects then choose procedures from here.
 */
import { ChangeDetectionStrategy, Component, OnInit, computed, effect, inject, signal, untracked } from '@angular/core';
import { IconComponent } from './icon';
import type { Procedure } from './protocol';
import { PROCEDURE_EXAMPLES, PROCEDURE_MAX, ProceduresService } from './procedures.service';
import { VillageService } from './village.service';

const EMPTY: Procedure = { name: '', description: '', body: '' };

@Component({
  selector: 'app-procedures-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { class: 'agents-view pr-view' },
  template: `
    <aside class="ag-list">
      <header>
        <h2>Procédures</h2>
        <button class="ag-new" type="button" (click)="startNew()"><app-icon name="plus" [size]="13" /> Nouvelle</button>
      </header>

      @if (svc.loaded() && !svc.list().length) {
        <p class="ag-note">Aucune procédure pour l’instant.</p>
      }
      @for (p of svc.list(); track p.id) {
        <button type="button" class="ag-item" [class.on]="editing()?.id === p.id" (click)="edit(p)">
          <span class="ag-dot pr-dot"></span>
          <span class="ag-item-body">
            <span class="ag-item-name">{{ p.name }}</span>
            <span class="ag-item-desc">{{ p.description || firstLine(p.body) }}</span>
            <span class="pr-used">{{ usedLabel(p) }}</span>
          </span>
        </button>
      }

      <section class="ag-import">
        <h3>Partir d’un exemple</h3>
        @for (x of examples; track x.name) {
          <button type="button" class="ag-imp-soc" (click)="startFrom(x)"><app-icon name="rules" [size]="13" />{{ x.name }}</button>
        }
      </section>
    </aside>

    <section class="ag-editor">
      @if (!editing()) {
        <div class="ag-empty pr-empty">
          <span class="ag-empty-icon"><app-icon name="rules" [size]="28" /></span>
          <h3>Procédures</h3>
          <p>Une procédure, ce sont des <b>règles à suivre</b> : ce que les agents doivent toujours faire, ou ne jamais faire, pendant une mission.</p>
          <ul class="pr-explain">
            <li><b>Toujours appliquée.</b> Elle est ajoutée aux instructions de chaque agent concerné, à l’embauche et à chaque réveil. Un skill, lui, n’est ouvert que quand la tâche s’y prête.</li>
            <li><b>Écrite une fois, choisie partout.</b> Dans les <b>Réglages</b> d’une société, tu la donnes à tous ses agents ; dans ceux d’un projet, aux seuls devs de ce projet.</li>
            <li><b>Courte et vérifiable.</b> « Lancer les tests avant de rendre la main » se vérifie ; « écrire du bon code », non.</li>
          </ul>
          <button type="button" class="ag-empty-go" (click)="startNew()"><app-icon name="plus" [size]="14" /> Créer une procédure</button>
        </div>
      } @else {
        <form (submit)="save($event)">
          <div class="ag-row">
            <label>
              Nom
              <input type="text" name="name" maxlength="80" [value]="editing()!.name" placeholder="Commits et branches" (input)="patch('name', $event)" />
            </label>
            <label class="ag-grow-field">
              Description — à quoi elle sert, en une ligne
              <input
                type="text"
                name="description"
                maxlength="500"
                [value]="editing()!.description"
                placeholder="Le format des commits et ce qu’on ne pousse jamais seul."
                (input)="patch('description', $event)"
              />
            </label>
          </div>

          <div class="pr-tip">
            <app-icon name="rules" [size]="14" />
            <span>
              Une procédure, ce sont des <b>règles à suivre</b> en permanence : « tests avant de rendre la main », « commits au format conventionnel »…
              Elle est ajoutée aux instructions des agents, à l’embauche et au réveil, avec la consigne de la respecter strictement.
              Écris une règle par ligne, à l’impératif.
            </span>
          </div>

          <label class="ag-full ag-grow">
            <span class="pr-body-head">
              Règles à suivre
              <span class="pr-count" [class.over]="editing()!.body.length > max">
                {{ editing()!.body.length.toLocaleString('fr-FR') }} / {{ max.toLocaleString('fr-FR') }}
              </span>
            </span>
            <textarea
              class="pr-body"
              name="body"
              spellcheck="false"
              [value]="editing()!.body"
              [placeholder]="placeholder"
              (input)="patch('body', $event)"
              (keydown)="onKey($event)"
            ></textarea>
          </label>

          @if (users().length) {
            <p class="pr-users">Suivie par : @for (u of users(); track u) { <span class="so-chip">{{ u }}</span> }</p>
          } @else if (editing()!.id) {
            <p class="pr-users dim">Personne ne la suit encore : choisis-la dans les Réglages d’une société ou d’un projet.</p>
          }

          <footer class="ag-actions">
            <button type="submit" [disabled]="busy() || !dirty() || !editing()!.name.trim() || editing()!.body.length > max">
              {{ busy() ? 'écriture…' : 'Enregistrer' }}
            </button>
            <button type="button" class="ag-del pr-plain" (click)="mdInput.click()">Importer un .md…</button>
            <input #mdInput type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" hidden (change)="importMd(mdInput)" />
            @if (editing()!.id) {
              <button type="button" class="ag-del" (click)="remove()">Supprimer</button>
            }
            <span class="ag-msg" [class]="msgKind()">{{ msg() || (dirty() ? 'modifications non enregistrées' : '') }}</span>
          </footer>
        </form>
      }
    </section>
  `,
})
export class ProceduresViewComponent implements OnInit {
  readonly svc = inject(ProceduresService);
  private readonly village = inject(VillageService);

  readonly examples = PROCEDURE_EXAMPLES;
  readonly max = PROCEDURE_MAX;
  readonly placeholder =
    'Ex. :\n- Écrire les tests avant de corriger un bug.\n- Lancer le lint et les tests avant de rendre la main.\n- Ne jamais pousser sans que l’utilisateur le demande.';

  readonly editing = signal<Procedure | null>(null);
  /** What was last loaded or saved, to tell an edit from a glance. */
  private readonly original = signal<Procedure | null>(null);
  readonly busy = signal(false);
  readonly msg = signal('');
  readonly msgKind = signal<'ok' | 'err' | ''>('');

  readonly dirty = computed(() => {
    const e = this.editing();
    const o = this.original();
    if (!e) return false;
    if (!o) return Boolean(e.name.trim() || e.body.trim() || e.description.trim());
    return e.name !== o.name || e.description !== o.description || e.body !== o.body;
  });

  /** Society and project names, to say who follows a procedure. */
  private readonly names = computed(() => {
    const m = new Map<string, string>();
    for (const s of this.village.world().societies) {
      if (!s.managed) continue;
      m.set(s.id, s.name);
      for (const p of s.projects ?? []) m.set(p.id, `${p.name} (projet)`);
    }
    return m;
  });

  readonly users = computed(() => {
    const id = this.editing()?.id;
    const p = id ? this.svc.list().find((x) => x.id === id) : null;
    if (!p?.usedBy) return [];
    const n = this.names();
    return [...p.usedBy.societies, ...p.usedBy.projects].map((x) => n.get(x)).filter((x): x is string => Boolean(x));
  });

  constructor() {
    // Opened from the settings: on one procedure, or on a new one.
    effect(() => {
      const f = this.svc.focus();
      const list = this.svc.list();
      if (!f || !this.svc.loaded()) return;
      untracked(() => {
        if (f === 'new') this.startNew();
        else {
          const p = list.find((x) => x.id === f);
          if (p) this.edit(p);
        }
        this.svc.focus.set(null);
      });
    });
  }

  ngOnInit(): void {
    void this.svc.load();
  }

  firstLine(body: string): string {
    return body.split('\n').find((l) => l.trim())?.replace(/^[-*\d.\s]+/, '') ?? '';
  }

  usedLabel(p: Procedure): string {
    const n = (p.usedBy?.societies.length ?? 0) + (p.usedBy?.projects.length ?? 0);
    return n ? `suivie par ${n} ${n > 1 ? 'équipes' : 'équipe'}` : 'pas encore utilisée';
  }

  /** Leaving unsaved rules behind is asked, not done. */
  private canLeave(): boolean {
    return !this.dirty() || confirm('Abandonner les modifications non enregistrées ?');
  }

  startNew(): void {
    this.startFrom(EMPTY);
  }

  startFrom(x: Procedure): void {
    if (!this.canLeave()) return;
    this.editing.set({ name: x.name, description: x.description, body: x.body });
    this.original.set(null);
    this.say('', '');
  }

  edit(p: Procedure): void {
    if (this.editing()?.id === p.id) return;
    if (!this.canLeave()) return;
    this.editing.set({ ...p });
    this.original.set({ ...p });
    this.say('', '');
  }

  patch(field: 'name' | 'description' | 'body', event: Event): void {
    const value = (event.target as HTMLInputElement | HTMLTextAreaElement).value;
    const current = this.editing();
    if (current) this.editing.set({ ...current, [field]: value });
    if (this.msgKind() === 'ok') this.say('', '');
  }

  /** Cmd/Ctrl+S saves; Tab indents rather than leaving the editor. */
  onKey(e: KeyboardEvent): void {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      void this.save(e);
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const t = e.target as HTMLTextAreaElement;
      t.setRangeText('  ', t.selectionStart, t.selectionEnd, 'end');
      this.patch('body', e);
    }
  }

  async importMd(input: HTMLInputElement): Promise<void> {
    const f = input.files?.[0];
    input.value = '';
    const current = this.editing();
    if (!f || !current) return;
    if (f.size > this.max * 4) {
      this.say(`${f.name} est trop gros`, 'err');
      return;
    }
    const text = (await f.text()).replace(/\r\n/g, '\n').trim();
    if (!text) {
      this.say('fichier vide', 'err');
      return;
    }
    const name = current.name.trim() || f.name.replace(/\.(md|markdown|txt)$/i, '');
    this.editing.set({ ...current, name, body: [current.body.trimEnd(), text].filter(Boolean).join('\n\n') });
    this.say(`${f.name} importé : pense à enregistrer`, 'ok');
  }

  async save(event: Event): Promise<void> {
    event.preventDefault();
    const p = this.editing();
    if (!p || this.busy() || !this.dirty()) return;
    this.busy.set(true);
    const r = await this.svc.save(p);
    this.busy.set(false);
    if (!r.ok || !r.procedure) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    this.editing.set({ ...r.procedure });
    this.original.set({ ...r.procedure });
    this.say('enregistrée', 'ok');
  }

  async remove(): Promise<void> {
    const p = this.editing();
    if (!p?.id) return;
    const who = this.users();
    const warn = who.length ? `\n\nElle ne sera plus suivie par : ${who.join(', ')}.` : '';
    if (!confirm(`Supprimer la procédure « ${p.name} » ?${warn}`)) return;
    const r = await this.svc.remove(p.id);
    if (!r.ok) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    this.editing.set(null);
    this.original.set(null);
  }

  private say(text: string, kind: 'ok' | 'err' | ''): void {
    this.msg.set(text);
    this.msgKind.set(kind);
  }
}
