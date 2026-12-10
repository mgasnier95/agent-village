/**
 * Telling the user an agent is waiting (RFC §3.11).
 *
 * The daemon already collapses repeats: it fires one alert per blocker hash
 * transition, so a agent blocked for ten minutes does not emit six hundred
 * notifications. The `tag` here is the same hash, which keeps a second page
 * from stacking a duplicate of a notification already on screen.
 */
import { Injectable, signal } from '@angular/core';
import type { AlertEvent, BlockerKind } from './protocol';

@Injectable({ providedIn: 'root' })
export class NotifyService {
  /** True while the browser has neither granted nor refused. */
  readonly canAsk = signal(supported() && Notification.permission === 'default');

  private audio: AudioContext | null = null;

  async ask(): Promise<void> {
    if (!supported()) return;
    await Notification.requestPermission();
    this.canAsk.set(Notification.permission === 'default');
  }

  notify(alert: AlertEvent): void {
    const title = `${alert.agent} attend une réponse`;
    const body = `${alert.society} — ${alert.blocker.label}`;
    if (supported() && Notification.permission === 'granted') {
      try {
        new Notification(title, { body, tag: alert.blocker.hash });
      } catch {
        /* some platforms refuse without a service worker */
      }
    }
    this.beep(alert.blocker.kind);
  }

  /** A whole mission has finished: the user's turn to review and deliver. */
  missionDone(missionId: string, title: string): void {
    if (supported() && Notification.permission === 'granted') {
      try {
        new Notification('Mission terminée ✓', { body: `${title} — à toi de relire`, tag: `done:${missionId}` });
      } catch {
        /* some platforms refuse without a service worker */
      }
    }
    this.chime();
  }

  /** Rising and bright: distinct from the two "someone waits" tones. */
  private chime(): void {
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      this.audio ??= new Ctor();
      const ctx = this.audio;
      if (ctx.state === 'suspended') void ctx.resume();
      const t = ctx.currentTime;
      [660, 880, 1320].forEach((f, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const at = t + i * 0.12;
        osc.type = 'sine';
        osc.frequency.setValueAtTime(f, at);
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.13, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.25);
        osc.connect(gain).connect(ctx.destination);
        osc.start(at);
        osc.stop(at + 0.27);
      });
    } catch {
      /* audio is a nicety, never a failure */
    }
  }

  /**
   * Two tones, so a permission and a question are distinguishable by ear
   * without looking at the screen — which is the entire point of the sound.
   */
  beep(kind: BlockerKind): void {
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      this.audio ??= new Ctor();
      const ctx = this.audio;
      if (ctx.state === 'suspended') void ctx.resume();

      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(kind === 'permission' ? 520 : 780, t);
      osc.frequency.setValueAtTime(kind === 'permission' ? 390 : 980, t + 0.11);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.16, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.34);
    } catch {
      /* audio is a nicety, never a failure */
    }
  }
}

const supported = (): boolean => 'Notification' in window;
