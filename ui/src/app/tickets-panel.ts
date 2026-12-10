/**
 * The panel the map's ticket board opens: my open tickets, and a mission to
 * start from any of them in this floor's society.
 *
 * Choosing one hands over to the society's panel, its mission form filled in
 * from the ticket: which projects, and which tools, stay the user's call.
 */
import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { IconComponent } from './icon';
import type { Society, Ticket } from './protocol';
import { TicketPickerComponent } from './ticket-picker';
import { TicketsService } from './tickets.service';

@Component({
  selector: 'app-tickets-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TicketPickerComponent, IconComponent],
  host: { class: 'sp-panel tk-panel' },
  template: `
    <header class="so-head">
      <div class="so-title">
        <h2><app-icon name="ticket" [size]="16" /> Tickets</h2>
        <p class="so-sub">
          @if (svc.status()?.connected) {
            Mes tickets ouverts · les missions partent dans {{ society().name }}
          } @else {
            Azure DevOps ou Jira
          }
        </p>
      </div>
      <button class="so-close" type="button" title="Fermer" (click)="close.emit()">✕</button>
    </header>
    <div class="so-body">
      @if (!society().projects.length) {
        <p class="so-hint">{{ society().name }} n’a encore aucun projet : ajoute-en un pour lancer une mission.</p>
      }
      <app-ticket-picker
        action="Lancer une mission"
        [taken]="taken()"
        (pick)="launch($event.ticket, $event.brief)"
        (connect)="openTickets.emit()"
      />
      @if (svc.status()?.connected) {
        <button type="button" class="so-link tk-panel-all" (click)="openTickets.emit()">Voir le tableau complet →</button>
      }
    </div>
  `,
})
export class TicketsPanelComponent {
  readonly svc = inject(TicketsService);
  readonly society = input.required<Society>();
  readonly close = output<void>();
  readonly openTickets = output<void>();

  readonly taken = computed(() => this.svc.inMission(this.society()));

  launch(ticket: Ticket, brief: string): void {
    if (!this.society().projects.length) return;
    this.svc.startMission(this.society().id, ticket, brief);
  }
}
