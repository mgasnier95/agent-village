/**
 * "Et si je veux y toucher moi-même ?"
 *
 * A manager's worktree is an ordinary directory with an ordinary checkout in
 * it, so editing it by hand needs no special mode — only a way to find it.
 * That was the whole gap: the path lived in the daemon's database and appeared
 * nowhere on screen.
 *
 * The page never sends a path, only "this manager" or "this society"; the
 * daemon looks the directory up itself. A client that could name a directory
 * could make the daemon open anything.
 */
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import type { OpenMode, Reply } from './protocol';
import { VillageService } from './village.service';

@Component({
  selector: 'app-open-folder',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'of' },
  template: `
    <button class="of-btn" type="button" [title]="hint('le Finder')" (click)="open('files')">
      dossier
    </button>
    @for (e of editors(); track e.id) {
      <button class="of-btn" type="button" [attr.data-ide]="e.id" [title]="hint(e.name)" (click)="open(e.id)">
        {{ e.name }}
      </button>
    }
    @if (msg()) { <span class="of-msg" [class.err]="err()">{{ msg() }}</span> }
  `,
})
export class OpenFolderComponent {
  readonly managerId = input<string | null>(null);
  readonly projectId = input<string | null>(null);
  /** A whole mission: every project of it, on its branch. */
  readonly missionId = input<string | null>(null);
  /** Shown in the tooltip. The daemon resolves the real one; this only tells. */
  readonly path = input<string | null>(null);

  private readonly village = inject(VillageService);

  /** VS Code, Rider: whichever the daemon found on this machine. */
  readonly editors = computed(() => this.village.tools().editors);
  readonly msg = signal('');
  readonly err = signal(false);

  hint(where: string): string {
    const p = this.path();
    return p ? `ouvrir ${p} dans ${where}` : `ouvrir le dossier dans ${where}`;
  }

  async open(mode: OpenMode): Promise<void> {
    const target = this.managerId()
      ? { managerId: this.managerId()! }
      : this.missionId()
        ? { missionId: this.missionId()! }
        : { projectId: this.projectId() ?? '' };

    const r = await this.village.send<Reply>({ type: 'open:path', ...target, mode });
    if (!r.ok) {
      this.msg.set(r.error ?? 'ouverture impossible');
      this.err.set(true);
      setTimeout(() => this.msg.set(''), 5000);
      return;
    }
    /*
     * Nothing visible happens in this window — the folder opens behind it, or
     * on another screen. Saying so is the difference between "it worked" and
     * "the button is broken".
     */
    this.err.set(false);
    this.msg.set('ouvert');
    setTimeout(() => this.msg.set(''), 2000);
  }
}
