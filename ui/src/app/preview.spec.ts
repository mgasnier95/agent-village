/**
 * The "lance le projet" button.
 *
 * Its whole job is to tell the truth about a process it does not own: not
 * started, starting, listening here, or dead. The state arrives on the stream
 * — long after the click that asked for it — so what is tested is that the
 * button follows the daemon rather than its own optimism.
 */
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signal } from '@angular/core';
import { Subject } from 'rxjs';
import type { Preview } from './protocol';
import { PreviewComponent } from './preview';
import { VillageService } from './village.service';

function preview(over: Partial<Preview> = {}): Preview {
  return {
    id: 'm1',
    label: 'village/test',
    dir: 'C:/av/w/soc/m1',
    command: 'npm run dev',
    port: 5173,
    url: 'http://127.0.0.1:5173/',
    guessed: false,
    state: 'running',
    startedAt: 1,
    exitCode: null,
    output: [],
    ...over,
  };
}

describe('le bouton d’aperçu', () => {
  let fixture: ComponentFixture<PreviewComponent>;
  let previews: ReturnType<typeof signal<Record<string, Preview>>>;
  let send: ReturnType<typeof vi.fn>;

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const button = (cls: string) => fixture.nativeElement.querySelector(cls) as HTMLElement | null;

  beforeEach(async () => {
    TestBed.resetTestingModule();
    previews = signal<Record<string, Preview>>({});
    send = vi.fn().mockResolvedValue({ ok: true, preview: null });

    TestBed.configureTestingModule({
      imports: [PreviewComponent],
      providers: [
        { provide: VillageService, useValue: { previews, world: signal(null), send } },
      ],
    });
    fixture = TestBed.createComponent(PreviewComponent);
  });

  it('propose de lancer quand rien ne tourne', () => {
    fixture.componentRef.setInput('managerId', 'm1');
    fixture.detectChanges();
    expect(text()).toContain('lancer le projet');
  });

  it('devient le lien dès que le daemon annonce l’URL', () => {
    fixture.componentRef.setInput('managerId', 'm1');
    fixture.detectChanges();

    previews.set({ m1: preview() });
    fixture.detectChanges();

    // The port is what identifies the server at a glance; the rest is noise.
    expect(button('.pv-open')?.textContent).toContain(':5173');
    expect(text()).not.toContain('lancer le projet');
  });

  it('ne prétend pas être prêt tant que le serveur n’a rien annoncé', () => {
    fixture.componentRef.setInput('managerId', 'm1');
    fixture.detectChanges();

    previews.set({ m1: preview({ state: 'starting', url: null }) });
    fixture.detectChanges();

    expect(text()).toContain('démarrage');
    expect(button('.pv-open')).toBeNull();
  });

  /*
   * A dev server that dies on boot is the common case — a missing dependency,
   * a port conflict, a syntax error. Its output is the answer, so it is shown
   * without being asked for.
   */
  it('montre la sortie quand le serveur meurt', () => {
    fixture.componentRef.setInput('managerId', 'm1');
    fixture.detectChanges();

    previews.set({
      m1: preview({ state: 'failed', url: null, exitCode: 1, output: ['Error: Cannot find module'] }),
    });
    fixture.detectChanges();

    expect(text()).toContain('code 1');
    expect(button('.pv-log')?.textContent).toContain('Cannot find module');
  });

  /*
   * A society and a manager could otherwise collide on one key, and the map
   * would show a society's server under a manager's button.
   */
  it('distingue la clé d’une société de celle d’un manager', () => {
    fixture.componentRef.setInput('projectId', 's1');
    fixture.detectChanges();

    previews.set({ m1: preview(), 's1': preview({ id: 's1', port: 4200 }) });
    fixture.detectChanges();
    expect(button('.pv-open')).toBeNull();

    previews.update((all) => ({ ...all, 'proj:s1': preview({ id: 'proj:s1', port: 4200, url: 'http://127.0.0.1:4200/' }) }));
    fixture.detectChanges();
    expect(button('.pv-open')?.textContent).toContain(':4200');
  });

  it('demande au daemon de démarrer, sans inventer d’état', async () => {
    fixture.componentRef.setInput('managerId', 'm1');
    fixture.detectChanges();

    (button('.pv-btn') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(send).toHaveBeenCalledWith({ type: 'preview:start', managerId: 'm1' });
    // Nothing was reported back, so the button has not promised anything.
    expect(button('.pv-open')).toBeNull();
  });
});
