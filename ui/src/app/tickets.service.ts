/**
 * The user's tickets, shared by every place that shows them.
 *
 * The Tickets view, the board on the map and the mission form all read the
 * same list: fetched once, refreshed every couple of minutes while something
 * is looking, and a mission started from a ticket in one place is known in
 * the others.
 */
import { Injectable, inject, signal } from '@angular/core';
import type { Society, Ticket, TicketProvider, TicketsReply } from './protocol';
import { VillageService } from './village.service';

/** Open tickets move; a list on screen stays current without a click. */
const REFRESH_MS = 2 * 60_000;

/** The brief a mission starts from: the ticket, its link, and its description. */
export function missionFromTicket(t: Ticket, description = ''): string {
  const head = `${t.key} — ${t.title}`;
  const meta = [`Ticket : ${t.url}`, [t.type, t.state, t.priority && `priorité ${t.priority}`].filter(Boolean).join(' · ')]
    .filter(Boolean)
    .join('\n');
  return [head, meta, description.trim()].filter(Boolean).join('\n\n');
}

/** A mission's title from a ticket: its key, then its title. */
export function titleFromTicket(t: Ticket): string {
  const title = `${t.key} ${t.title}`.replace(/\s+/g, ' ').trim();
  return title.length > 120 ? `${title.slice(0, 119)}…` : title;
}

/** The ticket a mission was started from: its title or its brief opens with the key. */
export function missionHasTicket(mission: { title?: string; text: string }, t: Ticket): boolean {
  const k = t.key.toLowerCase();
  return [mission.title ?? '', mission.text].some((v) => {
    const text = v.trim().toLowerCase();
    return text.startsWith(`${k} `) || text.startsWith(`${k}—`) || text === k;
  });
}

@Injectable({ providedIn: 'root' })
export class TicketsService {
  private readonly village = inject(VillageService);

  /** null until the daemon has answered. */
  readonly status = signal<TicketsReply | null>(null);
  readonly tickets = signal<Ticket[]>([]);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly fetchedAt = signal<number | null>(null);

  /**
   * A mission to compose from a ticket, for one society: set by the map's
   * ticket board, picked up by that society's panel, which opens its form.
   */
  readonly pending = signal<{ societyId: string; ticket: Ticket; brief?: string } | null>(null);

  private loading: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Load once; later calls reuse what is there. */
  ensure(): Promise<void> {
    this.loading ??= this.load();
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (this.status()?.connected && !this.busy() && document.visibilityState === 'visible') void this.refresh();
      }, REFRESH_MS);
    }
    return this.loading;
  }

  private async load(): Promise<void> {
    const s = await this.village.send<TicketsReply>({ type: 'tickets:status' });
    this.status.set(s.ok ? s : { ok: true, connected: false });
    if (s.ok && s.connected) await this.refresh();
  }

  async connect(input: { provider: TicketProvider; site: string; project: string; email: string; token: string }): Promise<boolean> {
    this.busy.set(true);
    this.error.set('');
    const r = await this.village.send<TicketsReply>({ type: 'tickets:connect', ...input });
    this.busy.set(false);
    if (!r.ok) {
      this.error.set(r.error ?? 'connexion impossible');
      return false;
    }
    this.status.set(r);
    this.tickets.set(r.tickets ?? []);
    this.fetchedAt.set(Date.now());
    return true;
  }

  async refresh(): Promise<void> {
    this.busy.set(true);
    const r = await this.village.send<TicketsReply>({ type: 'tickets:list' });
    this.busy.set(false);
    if (r.ok) {
      this.error.set('');
      this.tickets.set(r.tickets ?? []);
      this.fetchedAt.set(Date.now());
    } else if (r.connected === false) {
      this.status.set({ ok: true, connected: false });
      this.tickets.set([]);
    } else {
      this.error.set(r.error ?? 'impossible de lire les tickets');
    }
  }

  async disconnect(): Promise<void> {
    await this.village.send({ type: 'tickets:disconnect' });
    this.tickets.set([]);
    this.error.set('');
    this.status.set({ ok: true, connected: false });
  }

  /** The brief for a mission on this ticket, description included when it can be read. */
  async brief(t: Ticket): Promise<string> {
    const r = await this.village.send<{ ok: boolean; description?: string }>({ type: 'tickets:detail', ref: t.key.replace(/^#/, '') });
    return missionFromTicket(t, r.ok ? (r.description ?? '') : '');
  }

  /** Tickets that already have a mission in this society. */
  inMission(society: Society | null): Set<string> {
    const missions = society ? society.missions : [];
    return new Set(this.tickets().filter((t) => missions.some((m) => missionHasTicket(m, t))).map((t) => t.key));
  }

  /** Start a mission from a ticket in a society: its panel opens the form. */
  startMission(societyId: string, ticket: Ticket, brief?: string): void {
    this.pending.set({ societyId, ticket, brief });
  }
}
