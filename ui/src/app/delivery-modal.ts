/**
 * Delivery: the work is right, now commit it and open the pull request.
 *
 * Two steps, each validated by the user:
 *
 *   1. Commit — Claude proposes a message per project from the diff; the
 *      title is an input, already filled, and the details are editable too.
 *   2. Pull request — Claude writes it with the uhike-pr-writer skill; the
 *      preview shows it the way GitHub will, the title stays editable, the
 *      body can be edited as Markdown. « Créer la PR » pushes and opens it.
 *
 * Nothing is committed, pushed or opened before the matching click.
 */
import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type {
  CommitProposal,
  CommitProposalReply,
  CommitReply,
  DeliveryProject,
  DeliveryStatusReply,
  PrCreateReply,
  PrProposalReply,
  PullRequestRef,
} from './protocol';
import { renderMarkdown } from './markdown';
import { VillageService } from './village.service';

type Step = 'loading' | 'commit' | 'pr' | 'empty' | 'error';

interface CommitDraft extends CommitProposal {
  state: 'ready' | 'committing' | 'done' | 'err';
  error?: string;
  sha?: string;
  showFiles?: boolean;
}

interface PrDraft {
  key: string;
  name: string;
  branch: string;
  base: string;
  state: 'writing' | 'ready' | 'creating' | 'done' | 'err';
  title: string;
  body: string;
  tab: 'preview' | 'edit';
  existing: PullRequestRef | null;
  url?: string;
  updated?: boolean;
  error?: string;
}

@Component({
  selector: 'app-delivery-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'delivery-modal',
    '(keydown.escape)': 'tryClose()',
    tabindex: '0',
  },
  template: `
    <div class="dl-card" role="dialog" aria-label="Livrer le travail">
      <header class="dl-head">
        <span class="dl-title">Livrer le travail</span>
        <ol class="dl-steps">
          <li [class.on]="step() === 'commit'" [class.done]="step() === 'pr'">1 · Commit</li>
          <li [class.on]="step() === 'pr'">2 · Pull request</li>
        </ol>
        <button class="dm-close" type="button" title="fermer" [disabled]="busy()" (click)="tryClose()">×</button>
      </header>

      <div class="dl-body">
        @switch (step()) {
          @case ('loading') {
            <p class="dl-wait"><span class="tk-spin"></span> {{ waitLabel() }}</p>
          }
          @case ('error') {
            <p class="dl-err">{{ error() }}</p>
          }
          @case ('empty') {
            <p class="dl-note">Rien à livrer : aucun fichier modifié et aucun commit d’avance sur la base.</p>
          }

          <!-- =========================================================== commit -->
          @case ('commit') {
            <p class="dl-lead">
              Voici le commit proposé à partir des modifications. Corrige le titre si besoin, puis valide.
            </p>
            @for (c of commits(); track c.key) {
              <section class="dl-block" [class.done]="c.state === 'done'">
                <div class="dl-row">
                  @if (commits().length > 1 || c.folder) { <span class="dl-proj">{{ c.name }}</span> }
                  <button type="button" class="so-link" (click)="toggleFiles(c.key)">
                    {{ c.files.length }} fichier{{ c.files.length > 1 ? 's' : '' }} {{ c.showFiles ? '▾' : '▸' }}
                  </button>
                  @if (c.state === 'done') { <span class="dl-ok">✓ commité {{ c.sha }}</span> }
                </div>
                @if (c.showFiles) {
                  <ul class="dl-files">
                    @for (f of c.files; track f) { <li>{{ f }}</li> }
                  </ul>
                }
                @if (c.warning) { <p class="dl-warn">{{ c.warning }}</p> }
                <label class="dl-label" [attr.for]="'ct-' + c.key">Titre du commit</label>
                <input
                  [id]="'ct-' + c.key"
                  class="so-input dl-input"
                  type="text"
                  maxlength="200"
                  [value]="c.title"
                  [disabled]="c.state !== 'ready' && c.state !== 'err'"
                  (input)="setCommit(c.key, 'title', $any($event.target).value)"
                  (keydown.enter)="commitAll()"
                />
                <span class="dl-count" [class.long]="c.title.length > 72">{{ c.title.length }}/72</span>
                <label class="dl-label" [attr.for]="'cb-' + c.key">Détails (facultatif)</label>
                <textarea
                  [id]="'cb-' + c.key"
                  class="so-input dl-text"
                  rows="3"
                  [value]="c.body"
                  [disabled]="c.state !== 'ready' && c.state !== 'err'"
                  (input)="setCommit(c.key, 'body', $any($event.target).value)"
                ></textarea>
                @if (c.error) { <p class="dl-err">{{ c.error }}</p> }
              </section>
            }
            <footer class="dl-actions">
              <button type="button" class="so-btn ghost" [disabled]="busy()" (click)="close.emit()">Annuler</button>
              @if (aheadCount() > 0) {
                <button type="button" class="so-btn ghost" [disabled]="busy()" (click)="goPr()" title="Les commits déjà faits suffisent">
                  Passer à la PR sans commiter
                </button>
              }
              <button type="button" class="so-btn ghost" [disabled]="busy()" (click)="proposeCommits()">Proposer un autre message</button>
              <button type="button" class="so-btn primary" [disabled]="busy() || !canCommit()" (click)="commitAll()">
                {{ busy() ? 'Commit…' : 'Valider le commit' }}
              </button>
            </footer>
          }

          <!-- =============================================================== PR -->
          @case ('pr') {
            <p class="dl-lead">
              Aperçu de la PR rédigée avec le skill <b>uhike-pr-writer</b>. Le titre se modifie ici ; le texte, dans l’onglet Modifier.
            </p>
            @for (p of prs(); track p.key) {
              <section class="dl-block" [class.done]="p.state === 'done'">
                <div class="dl-row">
                  <span class="dl-proj">{{ p.name }}</span>
                  <span class="dl-branch">{{ p.branch }} → {{ p.base }}</span>
                </div>

                @switch (p.state) {
                  @case ('writing') {
                    <p class="dl-wait"><span class="tk-spin"></span> Rédaction de la PR… (une à deux minutes)</p>
                  }
                  @case ('done') {
                    <p class="dl-ok big">
                      ✓ PR {{ p.updated ? 'mise à jour' : 'créée' }} :
                      <a [href]="p.url" target="_blank" rel="noopener">{{ p.url }}</a>
                    </p>
                  }
                  @default {
                    @if (p.title || p.body) {
                      <label class="dl-label" [attr.for]="'pt-' + p.key">Titre de la PR</label>
                      <input
                        [id]="'pt-' + p.key"
                        class="so-input dl-input"
                        type="text"
                        [value]="p.title"
                        [disabled]="p.state === 'creating'"
                        (input)="setPr(p.key, { title: $any($event.target).value })"
                      />
                      <div class="dl-tabs">
                        <button type="button" [class.on]="p.tab === 'preview'" (click)="setPr(p.key, { tab: 'preview' })">Aperçu</button>
                        <button type="button" [class.on]="p.tab === 'edit'" (click)="setPr(p.key, { tab: 'edit' })">Modifier</button>
                      </div>
                      @if (p.tab === 'preview') {
                        <div class="dl-gh">
                          <div class="dl-gh-title">{{ p.title }}</div>
                          <article class="md" [innerHTML]="html(p.body)"></article>
                        </div>
                      } @else {
                        <textarea
                          class="so-input dl-text dl-md"
                          rows="18"
                          [value]="p.body"
                          [disabled]="p.state === 'creating'"
                          (input)="setPr(p.key, { body: $any($event.target).value })"
                        ></textarea>
                      }
                    }
                    @if (p.error) { <p class="dl-err">{{ p.error }}</p> }
                    <p class="dl-note small">
                      @if (p.existing) {
                        Cette branche a déjà une PR ouverte ({{ '#' + p.existing.number }}) : elle sera mise à jour.
                      } @else {
                        La branche sera poussée sur origin, puis la PR ouverte vers <code>{{ p.base }}</code>.
                      }
                    </p>
                    <div class="dl-actions inline">
                      <button type="button" class="so-btn ghost" [disabled]="p.state === 'creating'" (click)="proposePr(p.key)">Réécrire</button>
                      <button
                        type="button"
                        class="so-btn primary"
                        [disabled]="p.state === 'creating' || !p.title.trim() || !p.body.trim()"
                        (click)="createPr(p.key)"
                      >
                        {{ p.state === 'creating' ? 'Envoi…' : p.existing ? 'Valider et mettre à jour la PR' : 'Valider et créer la PR' }}
                      </button>
                    </div>
                  }
                }
              </section>
            } @empty {
              <p class="dl-note">Aucun commit à proposer en PR.</p>
            }
            <footer class="dl-actions">
              <button type="button" class="so-btn" [disabled]="busy()" (click)="close.emit()">
                {{ allPrsDone() ? 'Terminer' : 'Fermer' }}
              </button>
            </footer>
          }
        }
      </div>
    </div>
  `,
})
export class DeliveryModalComponent implements OnInit {
  readonly managerId = input.required<string>();
  readonly close = output<void>();

  private readonly village = inject(VillageService);

  readonly step = signal<Step>('loading');
  readonly waitLabel = signal('Lecture des modifications…');
  readonly error = signal('');
  readonly projects = signal<DeliveryProject[]>([]);
  readonly commits = signal<CommitDraft[]>([]);
  readonly prs = signal<PrDraft[]>([]);

  readonly busy = computed(
    () =>
      this.step() === 'loading' ||
      this.commits().some((c) => c.state === 'committing') ||
      this.prs().some((p) => p.state === 'creating'),
  );
  readonly aheadCount = computed(() => this.projects().filter((p) => p.ahead > 0).length);
  readonly canCommit = computed(() => {
    const todo = this.commits().filter((c) => c.state !== 'done');
    return todo.length > 0 && todo.every((c) => c.title.trim());
  });
  readonly allPrsDone = computed(() => this.prs().length > 0 && this.prs().every((p) => p.state === 'done'));

  ngOnInit(): void {
    void this.start();
  }

  private async start(): Promise<void> {
    const s = await this.refresh();
    if (!s) return;
    if (s.some((p) => p.pending.length)) await this.proposeCommits();
    else if (s.some((p) => p.ahead > 0)) this.goPr();
    else this.step.set('empty');
  }

  private async refresh(): Promise<DeliveryProject[] | null> {
    const r = await this.village.send<DeliveryStatusReply>({ type: 'delivery:status', managerId: this.managerId() });
    if (!r.ok) {
      this.error.set(r.error ?? 'lecture impossible');
      this.step.set('error');
      return null;
    }
    this.projects.set(r.projects ?? []);
    return r.projects ?? [];
  }

  // ------------------------------------------------------------------ commit

  async proposeCommits(): Promise<void> {
    this.waitLabel.set('Claude lit le diff et propose un message de commit…');
    this.step.set('loading');
    const r = await this.village.send<CommitProposalReply>({ type: 'delivery:proposeCommit', managerId: this.managerId() });
    if (!r.ok) {
      this.error.set(r.error ?? 'proposition impossible');
      this.step.set('error');
      return;
    }
    const list = r.proposals ?? [];
    if (!list.length) {
      if (this.aheadCount() > 0) this.goPr();
      else this.step.set('empty');
      return;
    }
    this.commits.set(list.map((p) => ({ ...p, state: 'ready' })));
    this.step.set('commit');
  }

  toggleFiles(key: string): void {
    this.commits.update((l) => l.map((c) => (c.key === key ? { ...c, showFiles: !c.showFiles } : c)));
  }

  setCommit(key: string, field: 'title' | 'body', value: string): void {
    this.commits.update((l) => l.map((c) => (c.key === key ? { ...c, [field]: value } : c)));
  }

  async commitAll(): Promise<void> {
    if (this.busy() || !this.canCommit()) return;
    for (const c of this.commits()) {
      if (c.state === 'done') continue;
      this.patchCommit(c.key, { state: 'committing', error: '' });
      const r = await this.village.send<CommitReply>({
        type: 'delivery:commit',
        managerId: this.managerId(),
        key: c.key,
        title: c.title,
        body: c.body,
      });
      this.patchCommit(c.key, r.ok ? { state: 'done', sha: r.sha } : { state: 'err', error: r.error ?? 'commit impossible' });
    }
    if (this.commits().every((c) => c.state === 'done')) {
      await this.refresh();
      this.goPr();
    }
  }

  private patchCommit(key: string, patch: Partial<CommitDraft>): void {
    this.commits.update((l) => l.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  }

  // ---------------------------------------------------------------------- PR

  goPr(): void {
    const ready = this.projects().filter((p) => p.ahead > 0);
    this.prs.set(
      ready.map((p) => ({
        key: p.key,
        name: p.name,
        branch: p.branch,
        base: p.base,
        state: 'writing',
        title: '',
        body: '',
        tab: 'preview',
        existing: p.pr && p.pr.state === 'OPEN' ? p.pr : null,
      })),
    );
    this.step.set('pr');
    for (const p of ready) void this.proposePr(p.key);
  }

  async proposePr(key: string): Promise<void> {
    this.setPr(key, { state: 'writing', error: '' });
    const r = await this.village.send<PrProposalReply>({ type: 'delivery:proposePr', managerId: this.managerId(), key });
    if (!r.ok) {
      this.setPr(key, { state: 'err', error: r.error ?? 'rédaction impossible' });
      return;
    }
    this.setPr(key, {
      state: 'ready',
      title: r.title ?? '',
      body: r.body ?? '',
      tab: 'preview',
      ...(r.pr && r.pr.state === 'OPEN' ? { existing: r.pr } : {}),
    });
  }

  setPr(key: string, patch: Partial<PrDraft>): void {
    this.prs.update((l) => l.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  }

  async createPr(key: string): Promise<void> {
    const p = this.prs().find((x) => x.key === key);
    if (!p || p.state === 'creating') return;
    this.setPr(key, { state: 'creating', error: '' });
    const r = await this.village.send<PrCreateReply>({
      type: 'delivery:createPr',
      managerId: this.managerId(),
      key,
      title: p.title,
      body: p.body,
    });
    this.setPr(key, r.ok ? { state: 'done', url: r.url, updated: r.updated } : { state: 'ready', error: r.error ?? 'création impossible' });
  }

  html(body: string): string {
    return renderMarkdown(body);
  }

  tryClose(): void {
    if (!this.busy()) this.close.emit();
  }
}
