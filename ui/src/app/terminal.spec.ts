/**
 * The diff explorer, clicked rather than assumed.
 *
 * An earlier round changed what the diff printed and never once pressed the
 * button — so the fix shipped, looked broken, and stayed "broken" for three
 * more exchanges. These tests press it.
 */
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { Subject } from 'rxjs';
import type { FileDiffReply, Manager, TreeReply } from './protocol';
import { TerminalComponent } from './terminal';
import { parseUnifiedDiff } from './diff-modal';
import { VillageService } from './village.service';

function manager(): Manager {
  return {
    id: 'm1',
    role: 'manager',
    missionId: 'mi1',
    projectId: null,
    projectName: null,
    folder: null,
    sessionId: 'sess-1',
    title: 'mission',
    mission: 'mission',
    branch: 'village/test-abc',
    worktreePath: 'C:/av/w/soc/m1',
    model: 'opus',
    state: 'thinking',
    action: null,
    ageMs: 1,
    blocker: null,
    color: 'blue',
    driveable: true,
    subagents: [],
  };
}

/** The whole project, not only what changed: the tree is there to navigate. */
const TREE: TreeReply = {
  ok: true,
  base: 'master',
  branch: 'village/test-abc',
  files: [
    { path: 'README.md' },
    { path: 'src/app/tab1.page.html', status: 'M', insertions: 4, deletions: 4 },
    { path: 'src/app/nouveau.ts', status: 'U', insertions: null, deletions: null },
    { path: 'src/lib/intact.ts' },
  ],
};

const DIFF: FileDiffReply = {
  ok: true,
  path: 'src/app/tab1.page.html',
  diff: [
    'diff --git a/src/app/tab1.page.html b/src/app/tab1.page.html',
    'index c421ce4..63deb6c 100644',
    '--- a/src/app/tab1.page.html',
    '+++ b/src/app/tab1.page.html',
    '@@ -124,7 +124,7 @@',
    ' <div class="segment-media">',
    '-  width="400" loading="lazy">',
    '+  width="400" loading="lazy" decoding="async">',
    ' </div>',
  ].join('\n'),
};

describe('l’explorateur de diff', () => {
  let fixture: ComponentFixture<TerminalComponent>;
  let send: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    if (!window.matchMedia) {
      window.matchMedia = ((q: string) => ({
        matches: false,
        media: q,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;
    }
  });

  beforeEach(async () => {
    TestBed.resetTestingModule();
    send = vi.fn().mockResolvedValue({ ok: true });
    TestBed.configureTestingModule({
      imports: [TerminalComponent],
      providers: [
        {
          provide: VillageService,
          useValue: {
            world: signal(null),
            link: signal('online'),
            // The header carries the preview and open-folder buttons, which
            // read these.
            previews: signal({}),
            tools: signal({ editor: null }),
            pty$: new Subject(),
            alert$: new Subject(),
            backlog$: new Subject(),
            send,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(TerminalComponent);
    fixture.detectChanges();

    send.mockResolvedValueOnce({ ok: true, buffer: '', live: true });
    await fixture.componentInstance.open(manager());
    fixture.detectChanges();
  });

  const modal = () => fixture.nativeElement.querySelector('.diff-modal');
  const diffButton = () => fixture.nativeElement.querySelector('.term-diff') as HTMLButtonElement;

  async function openExplorer(tree = TREE, diff = DIFF) {
    send.mockResolvedValueOnce(tree).mockResolvedValueOnce(diff);
    diffButton().click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('est fermé tant qu’on n’a pas cliqué', () => {
    expect(modal()).toBeNull();
  });

  it('s’ouvre sur l’arborescence du projet, pas seulement les changements', async () => {
    await openExplorer();
    expect(modal()).not.toBeNull();
    expect(send).toHaveBeenCalledWith({ type: 'manager:tree', managerId: 'm1' });

    const names = [...fixture.nativeElement.querySelectorAll('.dm-name')].map((e: Element) =>
      e.textContent?.trim(),
    );
    // Folders first, then files; `src/lib` is listed but stays folded.
    expect(names).toEqual(['src', 'app', 'nouveau.ts', 'tab1.page.html', 'lib', 'README.md']);
  });

  it('colore en vert le fichier changé et ses dossiers parents', async () => {
    await openExplorer();
    const green = [...fixture.nativeElement.querySelectorAll('.dm-row.touched')].map((e: Element) =>
      e.getAttribute('title'),
    );
    expect(green).toContain('src');
    expect(green).toContain('src/app');
    expect(green).toContain('src/app/tab1.page.html');
    // Untouched siblings stay grey.
    expect(green).not.toContain('src/lib');
    expect(green).not.toContain('README.md');
  });

  it('ouvre le premier fichier sans qu’on ait à cliquer', async () => {
    await openExplorer();
    expect(send).toHaveBeenCalledWith({
      type: 'manager:fileDiff',
      managerId: 'm1',
      path: 'src/app/tab1.page.html',
      full: false,
    });
    const text = fixture.nativeElement.querySelector('.dm-lines')?.textContent ?? '';
    expect(text).toContain('decoding="async"');
  });

  it('colore les lignes ajoutées et supprimées', async () => {
    await openExplorer();
    const kinds = [...fixture.nativeElement.querySelectorAll('.dm-line')].map((e: Element) =>
      e.getAttribute('data-k'),
    );
    expect(kinds).toContain('add');
    expect(kinds).toContain('del');
    expect(kinds).toContain('hunk');
  });

  it('dit quand il n’y a rien à montrer', async () => {
    await openExplorer({ ok: true, base: 'master', branch: 'b', files: [] });
    expect(fixture.nativeElement.querySelector('.dm-note')?.textContent).toContain(
      'aucun fichier modifié',
    );
  });

  it('rapporte une erreur du daemon plutôt que de rester vide', async () => {
    await openExplorer({ ok: false, error: 'manager inconnu' });
    expect(fixture.nativeElement.querySelector('.dm-err')?.textContent).toContain(
      'manager inconnu',
    );
  });
});

/*
 * A unified diff carries line numbers only in its hunk headers, so they are
 * recomputed. Getting this wrong means the numbers beside the code are lies,
 * which is worse than showing none.
 */
describe('la lecture d’un diff unifié', () => {
  it('numérote les deux côtés à partir de l’en-tête de section', () => {
    const lines = parseUnifiedDiff(
      ['@@ -10,3 +20,4 @@', ' garde', '-vieux', '+neuf', '+ajout', ' fin'].join('\n'),
    );
    expect(lines.map((l) => [l.kind, l.before, l.after])).toEqual([
      ['hunk', '', ''],
      ['ctx', '10', '20'],
      ['del', '11', ''],
      ['add', '', '21'],
      ['add', '', '22'],
      ['ctx', '12', '23'],
    ]);
  });

  it('écarte l’en-tête de git, qui n’est pas du contenu', () => {
    const lines = parseUnifiedDiff(
      ['diff --git a/x b/x', 'index 1..2 100644', '--- a/x', '+++ b/x', '@@ -1 +1 @@', '+a'].join('\n'),
    );
    expect(lines.map((l) => l.kind)).toEqual(['hunk', 'add']);
  });
});
