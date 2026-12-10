/**
 * The one link to the daemon: SSE down, POST up.
 *
 * The channel is Server-Sent Events rather than WebSocket (see `http.mjs`):
 * nothing to frame by hand, the browser reconnects on its own, and no extra
 * dependency. The cost is one HTTP round trip per outgoing message, which is
 * imperceptible over loopback.
 */
import { Injectable, signal } from '@angular/core';
import { Subject } from 'rxjs';
import type {
  AlertEvent,
  BacklogEvent,
  EditorInfo,
  OutboundMessage,
  Preview,
  PtyEvent,
  Reply,
  World,
} from './protocol';

export type LinkState =
  | 'offline'
  | 'online'
  | 'retrying'
  /** Host or Origin rejected: the page was reached under the wrong name. */
  | 'refused'
  /** Nothing answered on /api: the dev server has no proxy to the daemon. */
  | 'no-proxy'
  /** Something forwarded, nothing answered: the daemon is not running. */
  | 'no-daemon';

const EMPTY_WORLD: World = {
  now: 0,
  societies: [],
  counts: {
    total: 0,
    working: 0,
    blocked: 0,
    idle: 0,
    done: 0,
    thinking: 0,
    preparing: 0,
    orphan: 0,
  },
};

@Injectable({ providedIn: 'root' })
export class VillageService {
  readonly world = signal<World>(EMPTY_WORLD);
  readonly link = signal<LinkState>('offline');

  /**
   * Running dev servers, by target id.
   *
   * State rather than an event stream: a dev server announces its URL when it
   * pleases, and the panel that asked may have been closed and reopened by
   * then. Keeping the last word here means reopening shows the truth instead
   * of an empty button.
   */
  readonly previews = signal<Record<string, Preview>>({});

  /**
   * What the machine can do, asked once.
   *
   * `editor` is the command that will open a folder for editing, or null. A
   * button that offers VS Code on a machine without it is a button that only
   * fails, so the answer is fetched rather than assumed.
   */
  readonly tools = signal<{ editor: string | null; editors: EditorInfo[] }>({ editor: null, editors: [] });

  /** Transient streams: they are events, not state, so they are not signals. */
  readonly pty$ = new Subject<PtyEvent>();
  readonly alert$ = new Subject<AlertEvent>();
  readonly backlog$ = new Subject<BacklogEvent>();

  private source: EventSource | null = null;

  /**
   * Open the stream, but only once we know the daemon will talk to us.
   *
   * There is no token any more — the daemon admits on Host and Origin alone.
   * What can still go wrong is worth naming precisely, because every one of
   * these failures renders as the same thing otherwise: an empty village that
   * says nothing. EventSource makes that worse by never exposing an HTTP
   * status — a 403 and a dead daemon both surface as a generic `error` it
   * retries forever. So one plain fetch goes first and classifies.
   */
  async start(): Promise<void> {
    const verdict = await this.probe();
    if (verdict !== 'ok') {
      this.link.set(verdict);
      return;
    }
    this.connect();
    /*
     * The stream only carries CHANGES, so a page opened while a dev server is
     * already running would show every screen on the map dark until something
     * happened to it. One list at startup is what makes the map true.
     */
    void this.loadPreviews();
    void this.send<Reply & { editor?: string | null; editors?: EditorInfo[] }>({ type: 'open:tools' }).then((r) => {
      if (r.ok) this.tools.set({ editor: r.editor ?? null, editors: r.editors ?? [] });
    });
  }

  private async loadPreviews(): Promise<void> {
    const r = await this.send<Reply & { previews?: Preview[] }>({ type: 'preview:list' });
    if (!r.ok || !r.previews?.length) return;
    this.previews.update((all) => {
      const next = { ...all };
      for (const p of r.previews ?? []) next[p.id] = p;
      return next;
    });
  }

  private async probe(): Promise<'ok' | 'refused' | 'no-daemon' | 'no-proxy'> {
    let r: Response;
    try {
      r = await fetch('/api/world');
    } catch {
      return 'no-daemon';
    }
    if (r.status === 401 || r.status === 403) return 'refused';
    // Nothing owns this route: the dev server is answering for itself.
    if (r.status === 404) return 'no-proxy';
    // Something forwarded and got nothing back.
    if (r.status >= 500) return 'no-daemon';
    return 'ok';
  }

  private connect(): void {
    const es = new EventSource('/api/stream');
    this.source = es;

    es.addEventListener('open', () => this.link.set('online'));

    es.addEventListener('world', (e) => {
      const w = parse<World>(e);
      if (w) this.world.set(w);
    });

    es.addEventListener('pty', (e) => {
      const p = parse<PtyEvent>(e);
      if (p) this.pty$.next(p);
    });

    es.addEventListener('alert', (e) => {
      const a = parse<AlertEvent>(e);
      if (a) this.alert$.next(a);
    });

    es.addEventListener('preview', (e) => {
      const p = parse<Preview>(e);
      if (p?.id) this.previews.update((all) => ({ ...all, [p.id]: p }));
    });

    es.addEventListener('backlog', (e) => {
      const b = parse<BacklogEvent>(e);
      if (b?.length) this.backlog$.next(b);
    });

    /*
     * The frontend was rebuilt: this tab is now running stale code.
     *
     * `ng build --watch` rewrites dist/ but nothing reloads the page, so a
     * fixed bug is indistinguishable from an unfixed one until someone thinks
     * to hard-refresh. Nobody does.
     */
    es.addEventListener('reload', () => location.reload());

    // EventSource reconnects on its own; there is nothing to do but say so.
    es.addEventListener('error', () => this.link.set('retrying'));
  }

  /**
   * Upload one file for a mission. It is kept by the daemon until the mission
   * launches, and named only by the id returned here.
   */
  async upload(file: File): Promise<{ ok: boolean; id?: string; name?: string; size?: number; error?: string }> {
    try {
      const res = await fetch(`/api/upload?name=${encodeURIComponent(file.name || 'fichier')}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: file,
      });
      const r = await res.json().catch(() => null);
      return r ?? { ok: false, error: `envoi refusé (${res.status})` };
    } catch {
      return { ok: false, error: 'daemon injoignable' };
    }
  }

  /** Every action goes through here, so the transport lives in one place. */
  async send<T extends Reply = Reply>(message: OutboundMessage): Promise<T> {
    let res: Response;
    try {
      res = await fetch('/api/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(message),
      });
    } catch {
      return { ok: false, error: 'daemon injoignable' } as T;
    }

    if (res.status === 401 || res.status === 403) {
      // "HTTP 403" tells the user nothing they can act on.
      this.link.set('refused');
      return {
        ok: false,
        error: 'requête refusée — ouvre la page sur http://127.0.0.1:7787/',
      } as T;
    }
    /*
     * Two failures that look identical to the user and have opposite fixes.
     * Both used to surface as a bare status code, which said nothing anybody
     * could act on — and one of them got blamed on the session token.
     *
     *   404 — nothing answered this route. The dev server has no /api of its
     *         own, so this is a missing proxy.
     *   5xx — the proxy is there and forwarded, but the daemon did not answer.
     *         It is not running.
     */
    if (res.status === 404) {
      return {
        ok: false,
        error:
          'aucune route /api ici — le proxy du serveur de dev manque. Relance-le pour qu’il relise angular.json.',
      } as T;
    }
    if (res.status >= 500) {
      return {
        ok: false,
        error: 'le daemon ne répond pas — lance « npm start » dans un autre terminal.',
      } as T;
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` } as T;

    try {
      return (await res.json()) as T;
    } catch {
      return { ok: false, error: 'réponse illisible' } as T;
    }
  }

  stop(): void {
    this.source?.close();
    this.source = null;
  }
}

/** A malformed frame must never stop the loop. */
function parse<T>(e: Event): T | null {
  try {
    return JSON.parse((e as MessageEvent<string>).data) as T;
  } catch {
    return null;
  }
}
