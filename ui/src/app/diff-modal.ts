/**
 * The diff explorer.
 *
 * What a manager changed, read the way you would read it in an editor: the
 * folder tree on the left with the touched files marked, the before and after
 * on the right. The panel it replaces printed `git diff --stat` — a line of
 * plus signs, which says how much changed and never what.
 *
 * Committed and uncommitted work are shown together, because a mission in
 * flight has usually committed nothing and "what has this agent done" is a
 * question asked mostly while it is still working.
 */
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { BranchCommit, CommitsReply, DiffRange, FileDiffReply, ReadFileReply, Reply, TreeFile, TreeReply } from './protocol';
import { MAX_ROWS, buildTree, expandedForChanges, flatten, type TreeRow } from './tree';
import { VillageService } from './village.service';

/** One rendered line of a unified diff. */
interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'hunk' | 'meta';
  text: string;
  /** Line numbers either side, blank where the line does not exist. */
  before: string;
  after: string;
}

/** Reading stops being possible well before this; rendering stops here. */
const MAX_DIFF_LINES = 3000;
/** A whole file is read top to bottom: more room before the cut. */
const MAX_FULL_LINES = 20000;

/** The tree's width, remembered between openings. */
const TREE_KEY = 'av.diffTreeWidth';
const DEFAULT_TREE_WIDTH = 320;
const MIN_TREE = 160;
/** The user's last choice: changes only, or the whole file. */
const FULL_KEY = 'av.diffFull';

const STATUS_LABEL: Record<string, string> = {
  A: 'ajouté',
  M: 'modifié',
  D: 'supprimé',
  R: 'renommé',
  C: 'copié',
  U: 'nouveau',
};

@Component({
  selector: 'app-diff-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'diff-modal',
    '(keydown.escape)': 'requestClose()',
    tabindex: '0',
  },
  template: `
    <header class="dm-head">
      <span class="dm-title">Modifications</span>
      <span class="dm-branch">{{ branch() }}</span>
      <!-- Which slice of the branch: everything, the commits, the work in progress, or one commit. -->
      <select
        class="dm-range"
        aria-label="Quelles modifications voir"
        title="Quelles modifications voir"
        [value]="range()"
        (change)="setRange($any($event.target).value, $event)"
      >
        <option value="all">Tout depuis la base (commits + en cours)</option>
        <option value="committed">Seulement les commits de la branche</option>
        <option value="uncommitted">Seulement le travail en cours (pas commité)</option>
        @if (commits().length) {
          <optgroup label="Un seul commit">
            @for (c of commits(); track c.sha) {
              <option [value]="'commit:' + c.sha">
                {{ c.short }} · {{ c.folder ? '[' + c.folder + '] ' : '' }}{{ c.subject }}
              </option>
            }
          </optgroup>
        }
      </select>
      <span class="dm-sum">{{ summary() }}</span>
      <!-- The review is done: on to the commit, then the pull request. -->
      <button
        class="dm-finish"
        type="button"
        title="Proposer le commit puis la PR"
        [disabled]="loading() || !!error() || dirty()"
        (click)="finish.emit()"
      >
        ✓ J’ai fini, ça me convient
      </button>
      <button class="dm-close" type="button" title="fermer" (click)="requestClose()">×</button>
    </header>

    <div class="dm-body">
      <nav class="dm-tree" [style.width.px]="treeWidth()">
        @if (loading()) {
          <p class="dm-note">lecture…</p>
        } @else if (error()) {
          <p class="dm-note dm-err">{{ error() }}</p>
        } @else {
          @if (!changedCount()) {
            <p class="dm-note">aucun fichier modifié — l’arborescence est là pour se repérer.</p>
          }
          @for (row of rows(); track row.key) {
            <button
              type="button"
              class="dm-row"
              [class.is-dir]="row.node.isDir"
              [class.touched]="row.node.touched"
              [class.on]="selected() === row.node.path"
              [style.padding-left.px]="6 + row.depth * 13"
              [title]="row.node.path"
              (click)="onRow(row)"
            >
              @if (row.node.isDir) {
                <span class="dm-caret">{{ row.expanded ? '▾' : '▸' }}</span>
              } @else {
                <span class="dm-badge" [attr.data-s]="row.node.status ?? ''">{{
                  row.node.status ?? ''
                }}</span>
              }
              <span class="dm-name">{{ row.node.name }}</span>
              @if (!row.node.isDir && row.node.insertions != null) {
                <span class="dm-plus">+{{ row.node.insertions }}</span>
                <span class="dm-minus">−{{ row.node.deletions }}</span>
              }
            </button>
          }
          @if (rowsCapped()) {
            <p class="dm-note">
              affichage limité à {{ rows().length }} lignes — replie des dossiers pour voir le
              reste.
            </p>
          }
          @if (truncated()) {
            <p class="dm-note">arborescence tronquée — {{ total() }} fichiers au total.</p>
          }
        }
      </nav>
      <!-- Drag to widen or narrow the tree; double-click to put it back. -->
      <div
        class="dm-split"
        role="separator"
        aria-orientation="vertical"
        title="glisser pour élargir ou rétrécir · double-clic : taille par défaut"
        (pointerdown)="startResize($event)"
        (dblclick)="setTreeWidth(DEFAULT_TREE)"
      ></div>

      <section class="dm-diff">
        @if (!selected()) {
          <p class="dm-note">Choisis un fichier à gauche.</p>
        } @else if (diffLoading()) {
          <p class="dm-note">lecture du fichier…</p>
        } @else if (diffError()) {
          <p class="dm-note dm-err">{{ diffError() }}</p>
        } @else if (editing()) {
          <div class="dm-path dm-bar">
            <span class="dm-file">{{ selected() }} — modification{{ dirty() ? ' (non enregistrée)' : '' }}</span>
            @if (saveError()) { <span class="dm-err-inline">{{ saveError() }}</span> }
            @if (conflict()) {
              <button type="button" class="dm-tool" (click)="startEdit()">Recharger</button>
            }
            <button type="button" class="dm-tool" (click)="cancelEdit()">Annuler</button>
            <button type="button" class="dm-tool dm-save" [disabled]="saving() || !dirty()" (click)="save()" title="Enregistrer (⌘S)">
              {{ saving() ? 'Enregistrement…' : 'Enregistrer' }}
            </button>
          </div>
          <textarea
            class="dm-editor"
            spellcheck="false"
            [value]="draft()"
            (input)="draft.set($any($event.target).value)"
            (keydown)="onEditorKey($event)"
          ></textarea>
        } @else if (tooLarge()) {
          <p class="dm-note">fichier trop volumineux pour être affiché ici.</p>
        } @else {
          <div class="dm-path dm-bar">
            <span class="dm-file">{{ selected() }} — {{ statusLabel() }}</span>
            <span class="dm-seg" role="radiogroup" aria-label="Affichage">
              <button type="button" role="radio" [class.on]="!full()" [attr.aria-checked]="!full()" (click)="setFull(false)">Changements</button>
              <button type="button" role="radio" [class.on]="full()" [attr.aria-checked]="full()" (click)="setFull(true)" title="Charger tout le fichier, les changements à leur place">Fichier entier</button>
            </span>
            @if (canEdit()) {
              <button type="button" class="dm-tool" (click)="startEdit()" title="Modifier ce fichier directement dans le workspace">✎ Modifier</button>
            }
            @if (savedNote()) { <span class="dm-ok-inline">{{ savedNote() }}</span> }
          </div>
          <div class="dm-lines">
            @for (l of lines(); track $index) {
              <div class="dm-line" [attr.data-k]="l.kind">
                <span class="dm-ln">{{ l.before }}</span>
                <span class="dm-ln">{{ l.after }}</span>
                <span class="dm-txt">{{ l.text }}</span>
              </div>
            }
          </div>
          @if (linesCapped()) {
            <p class="dm-note">affichage tronqué aux {{ lines().length }} premières lignes.</p>
          }
        }
      </section>
    </div>
  `,
})
export class DiffModalComponent implements OnInit {
  readonly managerId = input.required<string>();
  readonly close = output<void>();
  /** The user approved what they read: the delivery takes over. */
  readonly finish = output<void>();

  private readonly village = inject(VillageService);
  private readonly host = inject(ElementRef<HTMLElement>);

  readonly loading = signal(true);
  readonly error = signal('');
  readonly branch = signal('');
  readonly files = signal<TreeFile[]>([]);
  /** The slice of the branch on screen; everything, until one picks otherwise. */
  readonly range = signal<DiffRange>('all');
  readonly commits = signal<BranchCommit[]>([]);
  readonly truncated = signal(false);
  readonly total = signal(0);

  /** Which directories are open. Ancestors of a change start open. */
  readonly expanded = signal<Set<string>>(new Set());

  readonly selected = signal('');
  readonly diffLoading = signal(false);
  readonly diffError = signal('');
  readonly tooLarge = signal(false);
  readonly lines = signal<DiffLine[]>([]);
  readonly linesCapped = signal(false);

  readonly maxLines = MAX_DIFF_LINES;
  readonly DEFAULT_TREE = DEFAULT_TREE_WIDTH;

  /** Whole file, changes in place, rather than the changes alone. */
  readonly full = signal(localStorage.getItem(FULL_KEY) === '1');
  readonly treeWidth = signal(clampWidth(Number(localStorage.getItem(TREE_KEY)) || DEFAULT_TREE_WIDTH));

  /** Editing the selected file in place. */
  readonly editing = signal(false);
  readonly draft = signal('');
  private readonly original = signal('');
  private hash = '';
  readonly saving = signal(false);
  readonly saveError = signal('');
  readonly conflict = signal(false);
  readonly savedNote = signal('');
  readonly dirty = computed(() => this.editing() && this.draft() !== this.original());

  /** A deleted file has nothing left to edit. */
  readonly canEdit = computed(() => {
    const f = this.files().find((x) => x.path === this.selected());
    return Boolean(this.selected()) && f?.status !== 'D';
  });

  /** Leaving with unsaved edits asks first. */
  requestClose(): void {
    if (this.dirty() && !confirm('Des modifications ne sont pas enregistrées. Fermer quand même ?')) return;
    this.close.emit();
  }

  setFull(on: boolean): void {
    this.full.set(on);
    localStorage.setItem(FULL_KEY, on ? '1' : '0');
    if (this.selected()) void this.openFile(this.selected());
  }

  // ------------------------------------------------------------- the tree's width
  setTreeWidth(px: number): void {
    const w = clampWidth(px);
    this.treeWidth.set(w);
    localStorage.setItem(TREE_KEY, String(w));
  }

  startResize(ev: PointerEvent): void {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = this.treeWidth();
    const move = (e: PointerEvent) => this.treeWidth.set(clampWidth(startW + e.clientX - startX));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('dm-resizing');
      localStorage.setItem(TREE_KEY, String(this.treeWidth()));
    };
    document.body.classList.add('dm-resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // ---------------------------------------------------------------- editing
  async startEdit(): Promise<void> {
    const path = this.selected();
    if (!path) return;
    this.saveError.set('');
    this.conflict.set(false);
    this.savedNote.set('');
    const r = await this.village.send<ReadFileReply>({ type: 'manager:readFile', managerId: this.managerId(), path });
    if (!r.ok) {
      this.diffError.set(r.error ?? 'lecture impossible');
      return;
    }
    this.original.set(r.content ?? '');
    this.draft.set(r.content ?? '');
    this.hash = r.hash ?? '';
    this.editing.set(true);
  }

  cancelEdit(): void {
    if (this.dirty() && !confirm('Abandonner les modifications non enregistrées ?')) return;
    this.editing.set(false);
    this.saveError.set('');
    this.conflict.set(false);
  }

  async save(): Promise<void> {
    if (!this.dirty() || this.saving()) return;
    this.saving.set(true);
    this.saveError.set('');
    const r = await this.village.send<Reply & { hash?: string; conflict?: boolean }>({
      type: 'manager:writeFile',
      managerId: this.managerId(),
      path: this.selected(),
      content: this.draft(),
      hash: this.hash,
    });
    this.saving.set(false);
    if (!r.ok) {
      this.saveError.set(r.error ?? 'enregistrement impossible');
      this.conflict.set(Boolean(r.conflict));
      return;
    }
    // Saved: back to the diff, which now shows the edit, and the counts follow.
    this.hash = r.hash ?? '';
    this.original.set(this.draft());
    this.editing.set(false);
    this.savedNote.set('enregistré');
    setTimeout(() => this.savedNote.set(''), 2500);
    void this.refreshTree();
    void this.openFile(this.selected(), { keepNote: true });
  }

  /** ⌘S / Ctrl+S saves; Tab inserts a tab instead of leaving the editor. */
  onEditorKey(ev: KeyboardEvent): void {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      void this.save();
      return;
    }
    if (ev.key === 'Escape') {
      // Escape leaves the editor, never the whole explorer.
      ev.stopPropagation();
      this.cancelEdit();
      return;
    }
    if (ev.key === 'Tab' && !ev.shiftKey) {
      ev.preventDefault();
      const el = ev.target as HTMLTextAreaElement;
      const { selectionStart: a, selectionEnd: b } = el;
      el.setRangeText('\t', a, b, 'end');
      this.draft.set(el.value);
    }
  }

  readonly changed = computed(() => this.files().filter((f) => f.status));
  readonly changedCount = computed(() => this.changed().length);

  readonly summary = computed(() => {
    const f = this.changed();
    if (!f.length) return 'aucune modification';
    const add = f.reduce((n, x) => n + (x.insertions ?? 0), 0);
    const del = f.reduce((n, x) => n + (x.deletions ?? 0), 0);
    return `${f.length} fichier${f.length > 1 ? 's' : ''} modifié${f.length > 1 ? 's' : ''} · +${add} −${del}`;
  });

  readonly tree = computed(() => buildTree(this.files()));
  readonly rows = computed(() => flatten(this.tree(), this.expanded()));
  readonly rowsCapped = computed(() => this.rows().length >= MAX_ROWS);

  readonly statusLabel = computed(() => {
    const f = this.files().find((x) => x.path === this.selected());
    return f?.status ? (STATUS_LABEL[f.status] ?? f.status) : 'inchangé';
  });

  /** A directory toggles; a file opens. */
  onRow(row: TreeRow): void {
    if (!row.node.isDir) {
      if (this.dirty() && !confirm('Des modifications ne sont pas enregistrées. Changer de fichier quand même ?')) return;
      this.editing.set(false);
      void this.openFile(row.node.path);
      return;
    }
    const next = new Set(this.expanded());
    if (next.has(row.node.path)) next.delete(row.node.path);
    else next.add(row.node.path);
    this.expanded.set(next);
  }

  /**
   * `ngOnInit`, not the constructor.
   *
   * A required input has no value while the component is being constructed —
   * reading it there throws NG0950, so the explorer opened and immediately
   * died with an empty panel. Inputs are set by the time init runs.
   */
  ngOnInit(): void {
    void this.load();
  }

  /** Another slice of the branch: the tree's marks and the diff follow. */
  setRange(value: string, ev?: Event): void {
    if (value === this.range()) return;
    if (this.dirty() && !confirm('Des modifications ne sont pas enregistrées. Changer de vue quand même ?')) {
      if (ev?.target) (ev.target as HTMLSelectElement).value = this.range();
      return;
    }
    this.editing.set(false);
    this.range.set(value as DiffRange);
    void this.load({ keep: this.selected() });
  }

  private async loadCommits(): Promise<void> {
    const r = await this.village.send<CommitsReply>({ type: 'manager:commits', managerId: this.managerId() });
    this.commits.set(r.ok ? (r.commits ?? []) : []);
  }

  private async load({ keep = '' } = {}): Promise<void> {
    this.loading.set(true);
    const r = await this.village.send<TreeReply>({
      type: 'manager:tree',
      managerId: this.managerId(),
      ...this.rangeArg(),
    });
    this.loading.set(false);
    if (!r.ok) {
      this.error.set(r.error ?? 'lecture impossible');
      return;
    }
    this.branch.set(r.branch ?? '');
    this.files.set(r.files ?? []);
    this.truncated.set(Boolean(r.truncated));
    this.total.set(r.total ?? 0);

    // Open the way to the work, and nothing else.
    this.expanded.set(expandedForChanges(this.tree()));

    // Stay on the file being read if this slice touches it; else the first change.
    const changed = (r.files ?? []).filter((f) => f.status);
    const next = changed.find((f) => f.path === keep) ?? changed[0];
    if (next) void this.openFile(next.path);
    else if (keep) {
      this.selected.set('');
      this.lines.set([]);
    }
    // After the first diff is asked for: the list of commits is not urgent.
    if (!keep) void this.loadCommits();
  }

  /** Sent only when not the default, so older daemons and messages stay the same. */
  private rangeArg(): { range?: DiffRange } {
    return this.range() === 'all' ? {} : { range: this.range() };
  }

  /** The tree again, quietly: after a save, its counts have moved. */
  private async refreshTree(): Promise<void> {
    const r = await this.village.send<TreeReply>({ type: 'manager:tree', managerId: this.managerId(), ...this.rangeArg() });
    if (r.ok) this.files.set(r.files ?? []);
  }

  async openFile(path: string, { keepNote = false } = {}): Promise<void> {
    this.selected.set(path);
    if (!keepNote) this.savedNote.set('');
    this.diffError.set('');
    this.tooLarge.set(false);
    this.lines.set([]);
    this.diffLoading.set(true);

    const r = await this.village.send<FileDiffReply>({
      type: 'manager:fileDiff',
      managerId: this.managerId(),
      path,
      full: this.full(),
      ...this.rangeArg(),
    });
    // Another file was chosen meanwhile: this answer is stale.
    if (this.selected() !== path) return;
    this.diffLoading.set(false);

    if (!r.ok) {
      this.diffError.set(r.error ?? 'diff indisponible');
      return;
    }
    if (r.tooLarge) {
      this.tooLarge.set(true);
      return;
    }
    /*
     * The daemon already refuses to send more than 400 kB, but 400 kB of diff
     * is still around ten thousand lines and three DOM nodes each. Reading is
     * capped where reading stops being possible anyway.
     */
    const parsed = parseUnifiedDiff(r.diff ?? '');
    const max = this.full() ? MAX_FULL_LINES : MAX_DIFF_LINES;
    this.linesCapped.set(parsed.length > max);
    this.lines.set(parsed.slice(0, max));
    // A whole file opens on its first change, not on line 1.
    if (this.full()) {
      setTimeout(() => {
        this.host.nativeElement.querySelector('.dm-line[data-k="add"], .dm-line[data-k="del"]')?.scrollIntoView({ block: 'center' });
      });
    }
  }
}

/** Wide enough to read names, never so wide the diff disappears. */
function clampWidth(px: number): number {
  const max = Math.max(MIN_TREE, Math.round(window.innerWidth * 0.7));
  return Math.min(max, Math.max(MIN_TREE, Math.round(px)));
}

/**
 * Turn `git diff` output into numbered lines.
 *
 * Parsed rather than rendered raw so both line numbers can be shown side by
 * side: reading a change is much easier when you can see where it lands in the
 * file, and a unified diff carries that only in its hunk headers.
 */
export function parseUnifiedDiff(text: string): DiffLine[] {
  const out: DiffLine[] = [];
  let before = 0;
  let after = 0;

  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git') || raw.startsWith('index ')) continue;
    if (raw.startsWith('--- ') || raw.startsWith('+++ ')) continue;

    if (raw.startsWith('@@')) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) {
        before = Number(m[1]);
        after = Number(m[2]);
      }
      out.push({ kind: 'hunk', text: raw, before: '', after: '' });
      continue;
    }
    if (raw.startsWith('@@ nouveau fichier @@')) {
      out.push({ kind: 'hunk', text: raw, before: '', after: '' });
      continue;
    }

    if (raw.startsWith('+')) {
      out.push({ kind: 'add', text: raw.slice(1), before: '', after: String(after++) });
    } else if (raw.startsWith('-')) {
      out.push({ kind: 'del', text: raw.slice(1), before: String(before++), after: '' });
    } else if (raw.startsWith('\\')) {
      out.push({ kind: 'meta', text: raw, before: '', after: '' });
    } else {
      out.push({
        kind: 'ctx',
        text: raw.startsWith(' ') ? raw.slice(1) : raw,
        before: String(before++),
        after: String(after++),
      });
    }
  }
  return out;
}
