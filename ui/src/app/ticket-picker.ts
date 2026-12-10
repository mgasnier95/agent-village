/**
 * A searchable list of my open tickets, each with one action.
 *
 * Used twice: in the mission form ("partir d'un ticket") and in the panel the
 * map's ticket board opens ("lancer une mission"). Not connected, it says so
 * and offers the way to connect instead of an empty list.
 */
import { ChangeDetectionStrategy, Component, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { IconComponent } from './icon';
import type { Ticket, TicketStage } from './protocol';
import { ago, typeColor } from './tickets-view';
import { TicketsService } from './tickets.service';

const STAGE_LABEL: Record<TicketStage, string> = { todo: 'À faire', doing: 'En cours', review: 'En revue', done: 'Fait' };
const STAGE_ORDER: TicketStage[] = ['doing', 'todo', 'review', 'done'];

@Component({
  selector: 'app-ticket-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { class: 'tp' },
  template: `
    @if (svc.status() === null) {
      <p class="tp-note"><span class="tk-spin"></span> Chargement des tickets…</p>
    } @else if (!svc.status()!.connected) {
      <div class="tp-off">
        <app-icon name="ticket" [size]="18" />
        <p>Connecte Azure DevOps ou Jira pour voir tes tickets ici.</p>
        <button type="button" class="so-btn primary" (click)="connect.emit()">Se connecter</button>
      </div>
    } @else {
      <div class="tp-tools">
        <label class="tk-search">
          <app-icon name="search" [size]="13" />
          <input type="search" placeholder="Chercher un ticket…" [value]="query()" (input)="query.set($any($event.target).value)" (keydown.enter)="$event.preventDefault()" />
        </label>
        <button type="button" class="tp-refresh" title="Actualiser" [disabled]="svc.busy()" (click)="svc.refresh()">
          <app-icon name="refresh" [size]="13" [class.tk-turning]="svc.busy()" />
        </button>
      </div>
      @if (svc.error()) { <p class="tk-error">{{ svc.error() }}</p> }
      <div class="tp-list">
        @for (t of shown(); track t.id) {
          <div class="tp-item" [class.taken]="taken().has(t.key)" [class.loading]="loadingKey() === t.key">
            <div class="tp-top">
              <span class="tk-type" [style.--t]="color(t.type)">{{ t.type || 'Ticket' }}</span>
              <a class="tk-key" [href]="t.url" target="_blank" rel="noopener" title="Ouvrir le ticket">{{ t.key }} <app-icon name="external" [size]="10" /></a>
              <span class="tp-stage" [attr.data-stage]="t.stage">{{ stage(t.stage) }}</span>
            </div>
            <p class="tp-title">{{ t.title }}</p>
            <div class="tp-foot">
              <span class="tp-meta">{{ t.project }}@if (t.updated) { · {{ when(t.updated) }} }</span>
              @if (taken().has(t.key)) {
                <span class="tk-inmission"><i></i>en mission</span>
              } @else {
                <button type="button" class="tp-go" [disabled]="loadingKey() !== null" (click)="choose(t)">
                  @if (loadingKey() === t.key) { <span class="tk-spin"></span> } @else { <app-icon name="team" [size]="12" /> }
                  {{ action() }}
                </button>
              }
            </div>
          </div>
        } @empty {
          <p class="tp-note">{{ query() ? 'Aucun ticket ne correspond.' : 'Aucun ticket ouvert ne t’est assigné.' }}</p>
        }
      </div>
    }
  `,
})
export class TicketPickerComponent implements OnInit {
  readonly svc = inject(TicketsService);

  /** The button on each ticket. */
  readonly action = input('Choisir');
  /** Ticket keys that already have a mission: shown, not offered again. */
  readonly taken = input<Set<string>>(new Set());
  /** A ticket was chosen, with the brief built from it (description included). */
  readonly pick = output<{ ticket: Ticket; brief: string }>();
  readonly connect = output<void>();

  readonly query = signal('');
  readonly loadingKey = signal<string | null>(null);

  readonly shown = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.svc
      .tickets()
      .filter((t) => !q || `${t.key} ${t.title} ${t.type} ${t.project}`.toLowerCase().includes(q))
      .sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage));
  });

  ngOnInit(): void {
    void this.svc.ensure();
  }

  color(type: string): string {
    return typeColor(type);
  }
  when(iso: string | null): string {
    return ago(iso);
  }
  stage(s: TicketStage): string {
    return STAGE_LABEL[s];
  }

  /** Reads the ticket's description first: the agents get the whole brief. */
  async choose(t: Ticket): Promise<void> {
    this.loadingKey.set(t.key);
    const brief = await this.svc.brief(t);
    this.loadingKey.set(null);
    this.pick.emit({ ticket: t, brief });
  }
}
