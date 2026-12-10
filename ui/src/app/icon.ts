/**
 * Line icons, drawn on a 16px grid with the current text colour.
 *
 * Emojis rendered differently on every system and clashed with the pixel
 * village; one hand-drawn set keeps the chrome quiet and consistent.
 */
import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

const PATHS: Record<string, string> = {
  village: 'M2.5 7.5 8 3l5.5 4.5M4 6.5V13h8V6.5M6.5 13v-3.5h3V13',
  list: 'M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01',
  agents:
    'M6 7.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5ZM1.75 13c.4-2.2 2.1-3.5 4.25-3.5s3.85 1.3 4.25 3.5M10.5 3.2a2.2 2.2 0 0 1 0 4.1M12 9.8c1.2.5 2 1.6 2.25 3.2',
  skills: 'M3 2.75h7.5a2 2 0 0 1 2 2v8.5H5a2 2 0 0 1-2-2v-8.5ZM3 11.25a2 2 0 0 1 2-2h7.5M6 5.5h4',
  bell: 'M4 10.5V7a4 4 0 0 1 8 0v3.5l1.25 1.5H2.75L4 10.5ZM6.5 13.5a1.6 1.6 0 0 0 3 0',
  plus: 'M8 3.5v9M3.5 8h9',
  folder: 'M2 4.5a1 1 0 0 1 1-1h3.2l1.3 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.5Z',
  building: 'M3 13.5V3.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v10M10 6.5h2a1 1 0 0 1 1 1v6M1.5 13.5h13M5.5 5h2M5.5 7.5h2M5.5 10h2',
  close: 'M4 4l8 8M12 4l-8 8',
  diff: 'M5 2.5v7M2 6h6M9.5 11h4.5M4 13.5h.01M12 2.5 4 13.5',
  team: 'M8 7a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM3 14c.5-2.6 2.5-4 5-4s4.5 1.4 5 4',
  stop: 'M4.5 4.5h7v7h-7z',
  exit: 'M9.5 3H12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H9.5M6.5 5.5 4 8l2.5 2.5M4 8h6.5',
  branch: 'M5 2.5v8M5 10.5a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5ZM11 6a1.75 1.75 0 1 0 0-3.5A1.75 1.75 0 0 0 11 6ZM11 6c0 3-6 2-6 4.5',
  spark: 'M8 2v3M8 11v3M2 8h3M11 8h3M4 4l1.8 1.8M10.2 10.2 12 12M12 4l-1.8 1.8M5.8 10.2 4 12',
  ticket: 'M2.5 4.5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v2a1.5 1.5 0 0 0 0 3v2a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-2a1.5 1.5 0 0 0 0-3v-2ZM10 3.5v9',
  refresh: 'M13 8a5 5 0 1 1-1.5-3.55M13 2.5v2.5h-2.5',
  external: 'M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3',
  search: 'M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM10.7 10.7 14 14',
  rules: 'M4 2.5h6l2.5 2.5v8.5a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1ZM5.5 7l1 1 2-2M5.5 10.5l1 1 2-2M10 7.5h1M10 11h1',
  lock: 'M4 7.5h8a1 1 0 0 1 1 1v4.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8.5a1 1 0 0 1 1-1ZM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5',
};

@Component({
  selector: 'app-icon',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'ic', 'aria-hidden': 'true' },
  template: `
    <svg viewBox="0 0 16 16" [attr.width]="size()" [attr.height]="size()">
      <path [attr.d]="d()" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  `,
})
export class IconComponent {
  readonly name = input.required<string>();
  readonly size = input(16);
  readonly d = computed(() => PATHS[this.name()] ?? '');
}

/**
 * The village's mark: a house in pixel art, the same grain as the map.
 * Rects on an 8×8 grid, crisp at any size thanks to `shape-rendering`.
 */
@Component({
  selector: 'app-logo',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'logo', 'aria-hidden': 'true' },
  template: `
    <svg viewBox="0 0 8 8" width="22" height="22" shape-rendering="crispEdges">
      <rect x="3" y="0" width="2" height="1" fill="#f4685f" />
      <rect x="2" y="1" width="4" height="1" fill="#f4685f" />
      <rect x="1" y="2" width="6" height="1" fill="#d8544c" />
      <rect x="0" y="3" width="8" height="1" fill="#b8433c" />
      <rect x="1" y="4" width="6" height="4" fill="#e9dcc0" />
      <rect x="2" y="5" width="1" height="1" fill="#5b9dff" />
      <rect x="5" y="5" width="1" height="1" fill="#5b9dff" />
      <rect x="3" y="5" width="2" height="3" fill="#8a5a3b" />
      <rect x="0" y="7" width="1" height="1" fill="#4ec98a" />
      <rect x="7" y="7" width="1" height="1" fill="#4ec98a" />
    </svg>
  `,
})
export class LogoComponent {}
