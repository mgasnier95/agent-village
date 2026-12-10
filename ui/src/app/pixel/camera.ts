/**
 * The camera: where the village is looked at from, and how close.
 *
 * Kept as pure functions over a plain object so the awkward parts — clamping
 * at the borders, holding the point under the cursor still while zooming, what
 * happens when the world is smaller than the window — are testable without a
 * canvas or a mouse.
 *
 * Panning is drag only. Edge-scrolling was here first, Age-of-Empires style,
 * and it was removed: the pointer has to cross the edge of the map to reach
 * anything else on screen, so the world slid away every time you went for the
 * terminal or a panel.
 */

export interface Camera {
  /** Top-left of the viewport, in world pixels. */
  x: number;
  y: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export interface World {
  width: number;
  height: number;
}

/**
 * Zoom bounds, in screen pixels per world pixel.
 *
 * The floor is what makes "show me the whole village" possible when the fleet
 * is large; the ceiling is where a 16px tile fills a sixth of the screen and
 * there is nothing left to magnify.
 */
export const MIN_SCALE = 0.3;
export const MAX_SCALE = 6;
/** The scale the village is drawn at by default. Pixel art wants an integer. */
export const DEFAULT_SCALE = 3;

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return DEFAULT_SCALE;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

/** The viewport in world pixels: what those screen pixels actually cover. */
export function viewAt(screen: Viewport, scale: number): Viewport {
  return { width: screen.width / scale, height: screen.height / scale };
}

/**
 * Keep the village on screen, loosely.
 *
 * The rule is only that the CENTRE of the viewport stays over the world: you
 * can drag any part of the village to the middle of the screen, at any zoom,
 * and the village can never be lost off-screen entirely.
 *
 * A strict clamp was here first — the viewport held inside the world, and a
 * world narrower than the window pinned centred. It froze that axis: with the
 * whole village fitting across, you could not move sideways at all, and had
 * to zoom right in before dragging did anything.
 */
export function clamp(cam: Camera, view: Viewport, world: World): Camera {
  const clampAxis = (value: number, viewSize: number, worldSize: number) =>
    Math.min(Math.max(value, -viewSize / 2), worldSize - viewSize / 2);
  return {
    x: clampAxis(cam.x, view.width, world.width),
    y: clampAxis(cam.y, view.height, world.height),
  };
}

/**
 * Zoom, keeping the world point under `anchor` exactly where it is.
 *
 * Zooming around the centre of the screen is the obvious implementation and
 * the wrong one: whatever you pointed at drifts away as you close in on it, so
 * you chase it with the mouse. `anchor` is in screen pixels from the canvas
 * corner — the same space a wheel event reports.
 */
export function zoomTo(
  cam: Camera,
  scale: number,
  next: number,
  anchor: { x: number; y: number },
  screen: Viewport,
  world: World,
): { cam: Camera; scale: number } {
  const to = clampScale(next);
  const point = { x: cam.x + anchor.x / scale, y: cam.y + anchor.y / scale };
  return {
    cam: clamp(
      { x: point.x - anchor.x / to, y: point.y - anchor.y / to },
      viewAt(screen, to),
      world,
    ),
    scale: to,
  };
}

/**
 * The largest scale at which the whole world still fits on screen.
 *
 * The margin keeps the outermost offices off the window frame — a village
 * touching all four edges reads as cut off rather than as fully shown.
 */
export function fitScale(screen: Viewport, world: World, margin = 32): number {
  const w = Math.max(1, world.width);
  const h = Math.max(1, world.height);
  return clampScale(
    Math.min((screen.width - margin) / w, (screen.height - margin) / h),
  );
}

/** Centre the camera on a world point, clamped. */
export function centreOn(
  point: { x: number; y: number },
  view: Viewport,
  world: World,
): Camera {
  return clamp({ x: point.x - view.width / 2, y: point.y - view.height / 2 }, view, world);
}
