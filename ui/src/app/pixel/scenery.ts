/**
 * The village's static scenery, painted once into one canvas.
 *
 * Theme: a company CAMPUS. Each society is a group of loft offices — light
 * oak floors, exposed brick, steel-framed glass roofs — around a glazed lobby
 * where the managers work. Outside: mown lawns, paved walks, a fountain, a car
 * park, a hedge, and the street that runs round the campus.
 *
 * Everything that does not move goes into one offscreen canvas at one world
 * pixel per pixel, drawn once per frame. Tiles drawn one by one at a
 * fractional zoom leave hairline seams that read as a grid; one image scaled
 * as a whole has none, and it keeps the frame cheap at every zoom.
 *
 * All of it is `fillRect` on whole pixels — discs included — so it stays pixel
 * art: no anti-aliased arcs, no gradients.
 */
import { TILE, type SpriteSet } from './sprites';
import { hash, type MapLayout, type Island, type District } from './layout';

/** How far the scenery reaches past the map, in tiles: the camera can look there. */
export const MARGIN = 28;
/** The campus grounds around the map, inside the hedge, in tiles. */
const CAMPUS = 6;
/** The street outside the hedge, in pixels. */
const STREET = 40;
/** Browsers refuse canvases much past this; the margin shrinks to fit. */
const MAX_SIDE = 8192;

/** The colour past the edge of the scenery: the canvas fills with it first. */
export const OUTSIDE = '#3d8445';

const C = {
  park: OUTSIDE,
  parkDark: '#367a3f',
  lawn: '#5aa85c',
  lawnStripe: '#53a056',
  lawnDeep: '#4a9550',
  tuft: '#6cbb6a',
  hedge: '#2f6e3a',
  hedgeLit: '#3f8a48',
  asphalt: '#454a52',
  asphaltLit: '#50565f',
  line: '#e9e4d6',
  kerbStone: '#b9b4a8',
  sidewalk: '#cfcabd',
  walk: '#dcd6c8',
  walkJoint: '#c3bcab',
  walkEdge: '#aaa392',
  concrete: '#cfc9bd',
  concreteJoint: '#b7b0a2',
  kerb: '#8f897d',
  kerbBlocked: '#c98a1e',
  kerbDone: '#3fae6e',
  terrazzo: '#e7e2d7',
  glassWall: '#9fd0f0',
  mullion: '#3d4452',
  water: '#4f9ad8',
  waterLit: '#9fd0f0',
  trunk: '#6b4a2e',
  leafDark: '#2d6b3a',
  leaf: '#3c8a47',
  leafLight: '#58a85a',
  shadow: 'rgba(0,0,0,0.22)',
  outline: '#1f232b',
  brick: '#9c4a35',
  brickLit: '#ad5640',
  brickDark: '#86402e',
  mortar: '#6f3426',
  plank: '#c99a63',
  plankAlt: '#c1915a',
  plankSeam: '#a2774a',
  steel: '#23272f',
  glass: '#9cc9ea',
  glassLight: '#d6ecfb',
  lamp: '#ffd36b',
  post: '#2f3440',
  pot: '#b5603f',
  leather: '#8a4b2a',
  leatherLit: '#a55d36',
};

const FLOWERS = ['#f4f1e8', '#f6d55c', '#f29bc1', '#9fc3ff', '#f4836f'];
const CARS = ['#c0504d', '#3f6fb5', '#e9e4da', '#2b2f36', '#d9a441', '#5d8a5a', '#8a8f98'];
const ART = ['#f4836f', '#f6d55c', '#5b9dff', '#4ec98a', '#a78bfa', '#f29bc1', '#3fc9d4'];

export interface SceneryLayer {
  canvas: HTMLCanvasElement;
  /** World position of the canvas' top-left pixel. */
  x: number;
  y: number;
}

/** What the scenery depends on: rebuilt only when this changes. */
export function sceneryKey(map: MapLayout): string {
  const r = (o: { x: number; y: number; w: number; h: number }) => `${o.x},${o.y},${o.w},${o.h}`;
  return JSON.stringify([
    map.width,
    map.height,
    map.districts.map((d) => [d.id, r(d), r(d.front), r(d.board), d.blocked, d.projects.map((o) => [o.id, r(o), o.color])]),
    map.islands.map((o) => [o.id, r(o), o.blocked, o.done, o.desks.map((k) => `${k.key}@${k.x},${k.y},${k.color},${k.role}`)]),
  ]);
}

export function paintScenery(map: MapLayout, sp: SpriteSet): SceneryLayer {
  const fit = Math.floor((MAX_SIDE - Math.max(map.width, map.height)) / 2 / TILE);
  const margin = Math.max(4, Math.min(MARGIN, fit)) * TILE;
  const canvas = document.createElement('canvas');
  canvas.width = map.width + margin * 2;
  canvas.height = map.height + margin * 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { canvas, x: -margin, y: -margin };
  ctx.imageSmoothingEnabled = false;
  ctx.translate(margin, margin);

  const p = new Painter(ctx);
  const world = { x: -margin, y: -margin, w: canvas.width, h: canvas.height };
  const campus = {
    x: -CAMPUS * TILE,
    y: -CAMPUS * TILE,
    w: map.width + CAMPUS * 2 * TILE,
    h: map.height + CAMPUS * 2 * TILE,
  };

  park(p, world, campus);
  street(p, campus);
  lawn(p, campus);
  walks(p, map, campus);
  grounds(p, map, campus);
  for (const d of map.districts) quarter(p, sp, d);
  for (const o of map.islands) island(p, o);

  return { canvas, x: -margin, y: -margin };
}

// ----------------------------------------------------------------- drawing

class Painter {
  constructor(readonly ctx: CanvasRenderingContext2D) {}
  rect(x: number, y: number, w: number, h: number, colour: string): void {
    this.ctx.fillStyle = colour;
    this.ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  }
  px(x: number, y: number, colour: string): void {
    this.rect(x, y, 1, 1, colour);
  }
  /** A filled pixel disc: one span per row, so the edge stays stepped. */
  disc(cx: number, cy: number, r: number, colour: string): void {
    this.ctx.fillStyle = colour;
    for (let dy = -r; dy <= r; dy++) {
      const half = Math.floor(Math.sqrt(r * r - dy * dy + r * 0.6));
      this.ctx.fillRect(Math.round(cx - half), Math.round(cy + dy), half * 2 + 1, 1);
    }
  }
  /** A flat oval, for shadows. */
  oval(cx: number, cy: number, rx: number, ry: number, colour: string): void {
    this.ctx.fillStyle = colour;
    for (let dy = -ry; dy <= ry; dy++) {
      const half = Math.floor(rx * Math.sqrt(1 - (dy * dy) / ((ry + 0.5) * (ry + 0.5))));
      this.ctx.fillRect(Math.round(cx - half), Math.round(cy + dy), half * 2 + 1, 1);
    }
  }
  sprite(img: CanvasImageSource, x: number, y: number): void {
    this.ctx.drawImage(img, Math.round(x), Math.round(y));
  }
}

type Rect = { x: number; y: number; w: number; h: number };

/**
 * Integer 2D noise. The string hash used for ids is fine for one key but
 * correlates along a row of `x,y` keys, which drew the water and the woods
 * in vertical stripes; this mixes both coordinates properly.
 */
function noise(x: number, y: number, seed = 0): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}
const inside = (r: Rect, x: number, y: number, pad = 0) =>
  x >= r.x - pad && y >= r.y - pad && x < r.x + r.w + pad && y < r.y + r.h + pad;


// ----------------------------------------------------------------- grounds

/** Past the street: a public park, darker, with trees scattered through it. */
function park(p: Painter, world: Rect, campus: Rect): void {
  p.rect(world.x, world.y, world.w, world.h, C.park);
  const keep = { x: campus.x - STREET - 10, y: campus.y - STREET - 10, w: campus.w + STREET * 2 + 20, h: campus.h + STREET * 2 + 20 };
  const trees: { x: number; y: number; r: number }[] = [];
  for (let ty = Math.floor(world.y / TILE); ty < (world.y + world.h) / TILE; ty++) {
    for (let tx = Math.floor(world.x / TILE); tx < (world.x + world.w) / TILE; tx++) {
      const n = noise(tx, ty, 7);
      const x = tx * TILE + 8;
      const y = ty * TILE + 8;
      if (n < 0.12) p.disc(x, y, 6, C.parkDark);
      if (n > 0.8 && !inside(keep, x, y, 8)) trees.push({ x: x + Math.floor(n * 6), y, r: 6 + Math.floor(n * 10) % 3 });
    }
  }
  trees.sort((a, b) => a.y - b.y);
  for (const t of trees) tree(p, t.x, t.y, t.r);
}

/** The street round the campus: sidewalks, asphalt, a dashed centre line. */
function street(p: Painter, c: Rect): void {
  const o = { x: c.x - STREET, y: c.y - STREET, w: c.w + STREET * 2, h: c.h + STREET * 2 };
  p.rect(o.x - 6, o.y - 6, o.w + 12, o.h + 12, C.sidewalk);
  p.rect(o.x - 1, o.y - 1, o.w + 2, o.h + 2, C.kerbStone);
  p.rect(o.x, o.y, o.w, o.h, C.asphalt);
  p.rect(c.x - 7, c.y - 7, c.w + 14, c.h + 14, C.kerbStone);
  p.rect(c.x - 6, c.y - 6, c.w + 12, c.h + 12, C.sidewalk);
  // Joints in the sidewalk, and a few lighter patches on the asphalt.
  for (let i = 0; i < (o.w + o.h) / 2; i++) {
    const n = noise(i, 3, 91);
    const side = i % 4;
    const along = noise(i, 5, 92);
    const x = side < 2 ? o.x + along * o.w : side === 2 ? o.x + 4 + n * (STREET - 20) : o.x + o.w - STREET + 10 + n * (STREET - 20);
    const y = side >= 2 ? o.y + along * o.h : side === 0 ? o.y + 4 + n * (STREET - 20) : o.y + o.h - STREET + 10 + n * (STREET - 20);
    p.rect(x, y, 3, 1, C.asphaltLit);
  }
  // Centre line, dashed, on all four sides.
  const mid = STREET / 2 - 3;
  for (let x = o.x + 12; x < o.x + o.w - 12; x += 16) {
    p.rect(x, o.y + mid, 8, 1, C.line);
    p.rect(x, o.y + o.h - mid - 1, 8, 1, C.line);
  }
  for (let y = o.y + 12; y < o.y + o.h - 12; y += 16) {
    p.rect(o.x + mid, y, 1, 8, C.line);
    p.rect(o.x + o.w - mid - 1, y, 1, 8, C.line);
  }
  // A crossing in front of the campus entrance.
  const cx = c.x + c.w / 2 - 16;
  p.rect(cx - 2, c.y + c.h + 6, 36, STREET - 6, C.asphalt);
  for (let x = cx; x < cx + 32; x += 6) p.rect(x, c.y + c.h + 9, 3, STREET - 12, C.line);
}

/** The lawn inside the hedge, mown in stripes, and the hedge itself. */
function lawn(p: Painter, c: Rect): void {
  p.rect(c.x, c.y, c.w, c.h, C.lawn);
  for (let x = c.x, i = 0; x < c.x + c.w; x += 24, i++) {
    if (i % 2) p.rect(x, c.y, 24, c.h, C.lawnStripe);
  }
  for (let ty = Math.floor(c.y / TILE); ty < (c.y + c.h) / TILE; ty++) {
    for (let tx = Math.floor(c.x / TILE); tx < (c.x + c.w) / TILE; tx++) {
      for (let k = 0; k < 3; k++) {
        const m = noise(tx, ty, 300 + k);
        p.rect(tx * TILE + Math.floor(m * 15), ty * TILE + Math.floor(noise(tx, ty, 310 + k) * 14), 1, 2, m > 0.5 ? C.lawnDeep : C.tuft);
      }
      const n = noise(tx, ty, 320);
      if (n > 0.965) {
        const f = FLOWERS[Math.floor(noise(tx, ty, 321) * FLOWERS.length)];
        const fx = tx * TILE + 4 + Math.floor(n * 80) % 8;
        const fy = ty * TILE + 6;
        p.px(fx, fy - 1, f);
        p.px(fx - 1, fy, f);
        p.px(fx + 1, fy, f);
        p.px(fx, fy + 1, f);
        p.px(fx, fy, '#f6d55c');
      }
    }
  }
  // Hedge: a thick dark band with a lit top edge, broken for the entrance.
  const hedge = (x: number, y: number, w: number, h: number) => {
    p.rect(x, y, w, h, C.hedge);
    p.rect(x, y, w, 2, C.hedgeLit);
    for (let i = x; i < x + w; i += 3) p.px(i, y + 2 + ((i / 3) % 2), C.hedgeLit);
  };
  const gate = c.x + c.w / 2 - 18;
  hedge(c.x, c.y, c.w, 6);
  hedge(c.x, c.y + c.h - 6, gate - c.x, 6);
  hedge(gate + 36, c.y + c.h - 6, c.x + c.w - gate - 36, 6);
  hedge(c.x, c.y, 6, c.h);
  hedge(c.x + c.w - 6, c.y, 6, c.h);
}

/**
 * Paved walks: a ring one tile outside every quarter. Quarters sit three
 * tiles apart, so two neighbours' rings land on the same tile and merge into
 * one walk between them. One more walk runs from the quarters to the gate.
 */
function walks(p: Painter, map: MapLayout, c: Rect): void {
  const slab = (x: number, y: number, w: number, h: number) => {
    p.rect(x, y, w, h, C.walkEdge);
    p.rect(x + 1, y + 1, w - 2, h - 2, C.walk);
  };
  const rings = map.districts.map((d) => ({ x: d.x - TILE * 2, y: d.y - TILE * 2, w: d.w + TILE * 4, h: d.h + TILE * 4 }));
  for (const r of rings) {
    slab(r.x, r.y, r.w, TILE);
    slab(r.x, r.y + r.h - TILE, r.w, TILE);
    slab(r.x, r.y, TILE, r.h);
    slab(r.x + r.w - TILE, r.y, TILE, r.h);
  }
  // To the gate, and to the fountain at the top.
  const gx = c.x + c.w / 2 - 16;
  slab(gx, map.height - TILE, 32, c.y + c.h - map.height + TILE);
  slab(gx, c.y + 6, 32, -c.y - 6 + TILE * 2);
  // Re-fill the joins so crossings read as one surface, then the joints.
  for (const r of rings) {
    p.rect(r.x + 1, r.y + 1, r.w - 2, TILE - 2, C.walk);
    p.rect(r.x + 1, r.y + r.h - TILE + 1, r.w - 2, TILE - 2, C.walk);
    p.rect(r.x + 1, r.y + 1, TILE - 2, r.h - 2, C.walk);
    p.rect(r.x + r.w - TILE + 1, r.y + 1, TILE - 2, r.h - 2, C.walk);
    for (let x = r.x + 8; x < r.x + r.w; x += 8) {
      p.rect(x, r.y + 1, 1, TILE - 2, C.walkJoint);
      p.rect(x, r.y + r.h - TILE + 1, 1, TILE - 2, C.walkJoint);
    }
    for (let y = r.y + 8; y < r.y + r.h; y += 8) {
      p.rect(r.x + 1, y, TILE - 2, 1, C.walkJoint);
      p.rect(r.x + r.w - TILE + 1, y, TILE - 2, 1, C.walkJoint);
    }
  }
  p.rect(gx + 1, map.height - TILE + 1, 30, c.y + c.h - map.height + TILE - 2, C.walk);
  p.rect(gx + 1, c.y + 7, 30, -c.y - 8 + TILE * 2, C.walk);
  for (let y = c.y + 8; y < c.y + c.h; y += 8) {
    if (y > TILE * 2 && y < map.height - TILE) continue;
    p.rect(gx + 1, y, 30, 1, C.walkJoint);
  }
  p.rect(gx + 16, c.y + 7, 1, -c.y - 8 + TILE * 2, C.walkJoint);
  p.rect(gx + 16, map.height - TILE + 1, 1, c.y + c.h - map.height + TILE - 2, C.walkJoint);
}

/** The fountain, the benches, the car park, and the trees lining the hedge. */
function grounds(p: Painter, map: MapLayout, c: Rect): void {
  const band = CAMPUS * TILE;
  const mid = c.x + c.w / 2;

  // Fountain in the top band, on the walk.
  const fy = c.y + band / 2;
  p.oval(mid + 2, fy + 3, 22, 14, C.shadow);
  p.disc(mid, fy, 20, C.kerbStone);
  p.disc(mid, fy, 18, '#a39e92');
  p.disc(mid, fy, 16, C.water);
  p.disc(mid - 3, fy - 3, 6, '#6fb0e2');
  p.disc(mid, fy, 4, C.kerbStone);
  p.rect(mid - 1, fy - 9, 2, 8, C.waterLit);
  p.px(mid - 3, fy - 7, C.waterLit);
  p.px(mid + 3, fy - 6, C.waterLit);
  for (const [dx, dy] of [[-12, 4], [10, -6], [6, 10], [-8, -10]]) p.rect(mid + dx, fy + dy, 2, 1, C.waterLit);
  // Benches either side of it.
  bench(p, mid - 52, fy - 4);
  bench(p, mid + 32, fy - 4);

  // Car park in the bottom band, left of the entrance walk.
  const lot = { x: c.x + 14, y: map.height + 8, w: Math.max(0, mid - 26 - (c.x + 14)), h: band - 22 };
  if (lot.w > 40) {
    p.rect(lot.x, lot.y, lot.w, lot.h, C.asphalt);
    p.rect(lot.x, lot.y, lot.w, 1, C.kerbStone);
    p.rect(lot.x, lot.y + lot.h - 1, lot.w, 1, C.kerbStone);
    const stalls = Math.floor((lot.w - 4) / 22);
    for (let i = 0; i <= stalls; i++) p.rect(lot.x + 2 + i * 22, lot.y + 2, 1, lot.h - 4, C.line);
    for (let i = 0; i < stalls; i++) {
      const n = noise(i, 1, 777);
      if (n < 0.35) continue;
      car(p, lot.x + 5 + i * 22, lot.y + 6 + Math.floor(n * 6), CARS[Math.floor(n * 100) % CARS.length]);
    }
  }
  // Bike racks and a planter on the right of the entrance.
  for (let i = 0; i < 4; i++) p.rect(mid + 30 + i * 6, map.height + 22, 1, 6, C.post);
  p.rect(mid + 28, map.height + 27, 24, 1, C.post);

  // Trees lining the inside of the hedge, regularly spaced.
  const line: { x: number; y: number }[] = [];
  for (let x = c.x + 20; x < c.x + c.w - 14; x += 44) {
    if (Math.abs(x - mid) > 70) line.push({ x, y: c.y + 18 });
  }
  for (let y = c.y + 60; y < c.y + c.h - 40; y += 44) {
    line.push({ x: c.x + 18, y });
    line.push({ x: c.x + c.w - 18, y });
  }
  for (let x = mid + 80; x < c.x + c.w - 14; x += 44) line.push({ x, y: c.y + c.h - 22 });
  line.sort((a, b) => a.y - b.y);
  for (const t of line) tree(p, t.x, t.y, 7);
}

function bench(p: Painter, x: number, y: number): void {
  p.rect(x + 1, y + 8, 20, 2, C.shadow);
  p.rect(x, y, 20, 3, '#7a5236');
  p.rect(x, y + 4, 20, 3, '#8d6240');
  p.rect(x, y, 20, 1, '#a57850');
  p.rect(x + 1, y + 7, 2, 2, C.post);
  p.rect(x + 17, y + 7, 2, 2, C.post);
}

function car(p: Painter, x: number, y: number, colour: string): void {
  p.rect(x + 1, y + 2, 13, 26, C.shadow);
  p.rect(x, y, 12, 25, C.outline);
  p.rect(x + 1, y + 1, 10, 23, colour);
  p.rect(x + 2, y + 5, 8, 4, '#2c3e50');
  p.rect(x + 2, y + 17, 8, 3, '#2c3e50');
  p.rect(x + 2, y + 10, 8, 6, 'rgba(255,255,255,0.12)');
  p.px(x + 2, y + 1, '#f6e7a1');
  p.px(x + 9, y + 1, '#f6e7a1');
  p.px(x + 2, y + 23, '#c0504d');
  p.px(x + 9, y + 23, '#c0504d');
}

function tree(p: Painter, x: number, y: number, r: number): void {
  p.oval(x + 2, y + r + 3, r, 2, C.shadow);
  p.rect(x - 1, y + r - 3, 3, 6, C.trunk);
  p.disc(x, y, r, C.leafDark);
  p.disc(x - 1, y - 1, r - 1, C.leaf);
  p.disc(x - 2, y - 3, Math.max(2, r - 4), C.leafLight);
  p.px(x + r - 3, y + 1, C.leafDark);
  p.px(x - 3, y + 2, C.leafDark);
}


// --------------------------------------------------------------- quarters

/**
 * A society is ONE open-plan floor: brick outer walls, steel-framed windows
 * along the back, the entrance in the front wall, and oak boards inside.
 * Its projects hang on the back wall, each on a board in its colour; its
 * missions are islands of desks on the floor (see `island`); the coffee
 * corner and a sofa sit by the entrance.
 */
function quarter(p: Painter, sp: SpriteSet, d: District): void {
  void sp;
  const { x, y, w, h } = d;
  p.rect(x + 5, y + 6, w, h, 'rgba(0,0,0,0.3)');

  // Oak boards across the whole floor.
  p.rect(x, y, w, h, C.plank);
  for (let py = y + TILE, row = 0; py < y + h - TILE; py += 4, row++) {
    p.rect(x, py, w, 3, row % 2 ? C.plankAlt : C.plank);
    p.rect(x, py + 3, w, 1, C.plankSeam);
    let jx = x + Math.floor(hash(`pj${d.id}${row}`) * 30);
    while (jx < x + w) {
      p.rect(jx, py, 1, 3, C.plankSeam);
      jx += 26 + Math.floor(hash(`pk${d.id}${row}${jx}`) * 22);
    }
  }

  // Back wall: exposed brick, with windows all along it and art between.
  bricks(p, `${d.id}b`, x, y, w, TILE);
  const cols = Math.floor(w / TILE);
  const onProject = (wx: number) =>
    [...d.projects, d.board].some((o) => wx + 34 > o.x && wx - 2 < o.x + o.w);
  for (let tx = 2; tx < cols - 3; tx += 3) {
    const wx = x + tx * TILE;
    if (onProject(wx)) continue;
    if (tx % 9 === 8) {
      art(p, `${d.id}${tx}`, wx + 8, y + 2);
      continue;
    }
    p.rect(wx, y + 1, 32, 14, C.steel);
    p.rect(wx + 1, y + 2, 30, 12, C.glass);
    p.rect(wx + 1, y + 2, 30, 3, C.glassLight);
    for (let m = 1; m < 4; m++) p.rect(wx + m * 8, y + 2, 1, 12, C.steel);
    p.rect(wx + 1, y + 8, 30, 1, C.steel);
    // Daylight falling across the boards.
    p.rect(wx - 2, y + TILE, 36, 26, 'rgba(255,244,214,0.09)');
    p.rect(wx + 2, y + TILE + 26, 28, 12, 'rgba(255,244,214,0.05)');
  }
  shelf(p, x + w - TILE * 2 - 4, y + 1);
  p.rect(x, y + TILE - 2, w, 2, C.outline);

  // Side walls, seen from above.
  const side = (sx: number) => {
    p.rect(sx, y, 6, h, C.outline);
    p.rect(sx + 1, y + 1, 4, h - 2, C.brickDark);
    for (let by = y + 3; by < y + h; by += 4) p.rect(sx + 1, by, 4, 1, C.mortar);
  };
  side(x);
  side(x + w - 6);
  if (d.blocked) {
    p.rect(x - 2, y - 2, w + 4, 2, C.kerbBlocked);
    p.rect(x - 2, y + h, w + 4, 2, C.kerbBlocked);
    p.rect(x - 2, y, 2, h, C.kerbBlocked);
    p.rect(x + w, y, 2, h, C.kerbBlocked);
  }

  // Front wall, with glazed double doors in the middle and a mat outside.
  const fy = y + h - TILE;
  p.rect(x, fy, w, TILE, C.outline);
  bricks(p, `${d.id}f`, x + 1, fy + 1, w - 2, TILE - 2);
  const door = { x: x + w / 2 - 16, y: fy, w: 32, h: TILE };
  p.rect(door.x - 1, door.y, door.w + 2, door.h, C.steel);
  p.rect(door.x + 1, door.y + 1, door.w - 2, door.h - 3, C.glass);
  p.rect(door.x + 1, door.y + 1, door.w - 2, 2, C.glassLight);
  p.rect(door.x + door.w / 2, door.y + 1, 1, door.h - 3, C.steel);
  p.rect(door.x - 4, door.y + door.h, door.w + 8, 5, '#6a3a40');

  // The projects on the back wall: a board in each one's colour behind its
  // screen (lit by the canvas), the legend for the colours on the desks.
  for (const o of d.projects) {
    const bx = o.x + 8;
    const bw = o.w - 16;
    p.rect(bx, y + 1, bw, TILE - 3, C.outline);
    p.rect(bx + 1, y + 2, bw - 2, TILE - 5, '#2b303b');
    p.rect(bx + 1, y + TILE - 5, bw - 2, 2, o.color);
    // A low cabinet below it, in the same colour.
    p.rect(bx + 2, y + TILE, bw - 4, 6, C.outline);
    p.rect(bx + 3, y + TILE, bw - 6, 5, shade(o.color, 0.8));
    p.rect(bx + 3, y + TILE, bw - 6, 1, o.color);
  }

  ticketBoard(p, d.board);

  // The front of the floor: the coffee corner and a sofa round a low table.
  const fr = d.front;
  coffee(p, fr.x + fr.w - 76, fr.y + 10);
  const lx = fr.x + 34;
  const ly = fr.y + 6;
  p.rect(lx - 4, ly + 10, 54, 24, '#d8cbb0');
  p.rect(lx - 3, ly + 11, 52, 22, '#e8dcc3');
  sofa(p, lx, ly);
  p.rect(lx + 12, ly + 19, 20, 8, C.outline);
  p.rect(lx + 13, ly + 19, 18, 6, '#7d5636');
  p.rect(lx + 13, ly + 19, 18, 1, '#9a6d45');
  p.rect(lx + 16, ly + 20, 4, 3, '#f4f1e8');
  pottedPlant(p, x + 10, fy - 22);
  pottedPlant(p, x + w - 26, fy - 22);
}

/**
 * The ticket board: a whiteboard in three columns on the wall, and a low
 * cabinet under it. Its sticky notes are the user's tickets, drawn live by
 * the canvas — here only the board itself.
 */
function ticketBoard(p: Painter, b: { x: number; y: number; w: number }): void {
  const x = b.x;
  const y = b.y;
  const w = b.w;
  p.rect(x, y + 1, w, TILE - 2, C.steel);
  p.rect(x + 1, y + 2, w - 2, TILE - 4, '#f4f1e8');
  p.rect(x + 1, y + 2, w - 2, 1, '#ffffff');
  for (let c = 1; c < 3; c++) p.rect(x + Math.round((w * c) / 3), y + 2, 1, TILE - 4, '#cfc9bd');
  // Marker tray.
  p.rect(x + 4, y + TILE - 2, w - 8, 2, '#8a8f98');
  p.px(x + 8, y + TILE - 2, '#c0504d');
  p.px(x + 11, y + TILE - 2, '#3f6fb5');
  // A low cabinet under it, like the projects'.
  p.rect(x + 2, y + TILE, w - 4, 6, C.outline);
  p.rect(x + 3, y + TILE, w - 6, 5, '#d4cfc4');
  p.rect(x + 3, y + TILE, w - 6, 1, '#f4f1e8');
}

/** A framed print on the brick. */
function art(p: Painter, seed: string, x: number, y: number): void {
  const n = hash(`art${seed}`);
  p.rect(x, y, 16, 12, C.steel);
  p.rect(x + 1, y + 1, 14, 10, '#f4f1e8');
  p.rect(x + 2, y + 2, 6 + Math.floor(n * 4), 4, ART[Math.floor(n * ART.length)]);
  p.rect(x + 7, y + 6, 6, 4, ART[Math.floor(n * 31) % ART.length]);
}

/** A counter with a coffee machine, mugs and a little fridge. */
function coffee(p: Painter, x: number, y: number): void {
  p.rect(x + 1, y + 18, 60, 3, C.shadow);
  p.rect(x, y, 60, 18, C.outline);
  p.rect(x + 1, y + 1, 58, 11, '#e6e1d6');
  p.rect(x + 1, y + 12, 58, 5, '#c4bdaf');
  p.rect(x + 6, y - 6, 12, 14, C.outline);
  p.rect(x + 7, y - 5, 10, 12, '#3b4150');
  p.rect(x + 9, y - 3, 6, 3, '#f4836f');
  p.rect(x + 10, y + 3, 4, 3, '#f4f1e8');
  for (let i = 0; i < 3; i++) p.rect(x + 24 + i * 6, y + 4, 4, 4, i === 1 ? '#c0504d' : '#f4f1e8');
  p.rect(x + 44, y - 4, 13, 21, C.outline);
  p.rect(x + 45, y - 3, 11, 19, '#d9dee6');
  p.rect(x + 54, y + 2, 1, 6, '#8a8f98');
}

function planter(p: Painter, x: number, y: number): void {
  p.rect(x, y + 6, 12, 7, C.outline);
  p.rect(x + 1, y + 7, 10, 5, C.pot);
  p.rect(x + 1, y + 7, 10, 1, '#cf7a57');
  p.disc(x + 6, y + 4, 4, C.leafDark);
  p.disc(x + 5, y + 3, 3, C.leaf);
  p.px(x + 4, y + 2, FLOWERS[1]);
  p.px(x + 8, y + 4, FLOWERS[2]);
}



// --------------------------------------------------------------- islands

/**
 * A mission's island: one long bench of desks on a carpet, the manager's at
 * the head in walnut, each dev's front panel striped in its project's colour.
 * The team reads as one table; the colours say who works on what.
 */
function island(p: Painter, o: Island): void {
  const colour = '#5d6474';
  const lit = shade(colour, 1.05);
  const a = { x: o.x + 2, y: o.y + 4, w: o.w - 4, h: o.h - 6 };
  p.rect(a.x + 2, a.y + 2, a.w, a.h, 'rgba(0,0,0,0.12)');
  p.rect(a.x, a.y, a.w, a.h, shade(colour, 0.82));
  p.rect(a.x + 2, a.y + 2, a.w - 4, a.h - 4, colour);
  for (let ty = 0; ty * 16 < a.h - 4; ty++) {
    for (let tx = 0; tx * 16 < a.w - 4; tx++) {
      if ((tx + ty) % 2) continue;
      const tw = Math.min(16, a.w - 4 - tx * 16);
      const th = Math.min(16, a.h - 4 - ty * 16);
      p.rect(a.x + 2 + tx * 16, a.y + 2 + ty * 16, tw, th, lit);
    }
  }
  // Amber when someone needs you, green when the whole mission is done.
  const kerb = o.blocked ? C.kerbBlocked : o.done ? C.kerbDone : null;
  if (kerb) {
    p.rect(a.x - 2, a.y - 2, a.w + 4, 2, kerb);
    p.rect(a.x - 2, a.y + a.h, a.w + 4, 2, kerb);
    p.rect(a.x - 2, a.y, 2, a.h, kerb);
    p.rect(a.x + a.w, a.y, 2, a.h, kerb);
  }
  for (const k of o.desks) workstation(p, k.key, k.x, k.y, k.role === 'manager' && !k.color, k.color);
}

/** Scale a hex colour's brightness. */
function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1), 16);
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v * f)));
  return `rgb(${c((n >> 16) & 255)},${c((n >> 8) & 255)},${c(n & 255)})`;
}

function bricks(p: Painter, seed: string, x: number, y: number, w: number, h: number): void {
  p.rect(x, y, w, h, C.mortar);
  for (let by = y, row = 0; by < y + h; by += 4, row++) {
    for (let bx = x - (row % 2 ? 4 : 0); bx < x + w; bx += 8) {
      const n = hash(`${seed}${bx},${by}`);
      const x0 = Math.max(x, bx);
      const x1 = Math.min(x + w, bx + 7);
      const bh = Math.min(3, y + h - by);
      if (x1 <= x0 || bh <= 0) continue;
      p.rect(x0, by, x1 - x0, bh, n > 0.8 ? C.brickLit : n < 0.2 ? C.brickDark : C.brick);
    }
  }
}

function sofa(p: Painter, x: number, y: number): void {
  p.rect(x + 1, y + 14, 44, 3, C.shadow);
  p.rect(x, y, 44, 15, C.outline);
  p.rect(x + 1, y + 1, 42, 6, C.leather);
  p.rect(x + 1, y + 1, 42, 1, C.leatherLit);
  p.rect(x + 1, y + 7, 5, 7, C.leather);
  p.rect(x + 38, y + 7, 5, 7, C.leather);
  p.rect(x + 6, y + 7, 32, 7, C.leatherLit);
  p.rect(x + 21, y + 7, 1, 7, C.leather);
}

function shelf(p: Painter, x: number, y: number): void {
  p.rect(x, y, 30, 13, C.outline);
  p.rect(x + 1, y + 1, 28, 11, '#5d4637');
  p.rect(x + 1, y + 6, 28, 1, C.outline);
  const books = ['#c0504d', '#4f81bd', '#9bbb59', '#f6d55c', '#8064a2', '#e8a65d'];
  for (let i = 0, bx = x + 2; bx < x + 27; i++) {
    const bw = 2 + (i % 2);
    p.rect(bx, y + 2 + (i % 3 === 0 ? 1 : 0), bw, 4 - (i % 3 === 0 ? 1 : 0), books[i % books.length]);
    p.rect(bx + 1, y + 8, bw, 3, books[(i + 3) % books.length]);
    bx += bw + 1;
  }
}

function pottedPlant(p: Painter, x: number, y: number): void {
  p.oval(x + 7, y + 17, 6, 1, C.shadow);
  p.rect(x + 3, y + 10, 9, 7, C.outline);
  p.rect(x + 4, y + 11, 7, 5, C.pot);
  p.disc(x + 7, y + 6, 5, C.leafDark);
  p.disc(x + 6, y + 5, 4, C.leaf);
  p.px(x + 4, y + 3, C.leafLight);
  p.px(x + 8, y + 4, C.leafLight);
}

/** Where a desk's monitor glass is, relative to the desk spot: drawn live by the canvas. */
export const GLASS = { dx: 16, dy: -6, w: 16, h: 9 };

/**
 * A workstation, seen from the chair's side: the monitor facing whoever sits
 * there, the keyboard in front of it, and the clutter of a real desk. The
 * glass is left dark here: the canvas lights it with what the agent is doing.
 */
function workstation(p: Painter, key: string, x: number, y: number, lead = false, tag: string | null = null): void {
  // White desks on black legs: the agency look, and it lifts off the oak floor.
  // The one who runs the mission gets walnut.
  const top = lead ? '#7a5236' : '#e6e1d6';
  const topLit = lead ? '#946543' : '#f6f3ec';
  const front = lead ? '#5e3e29' : '#c4bdaf';
  // Shadow, then the desk top and its front panel.
  p.rect(x + 2, y + 22, 46, 3, C.shadow);
  p.rect(x, y + 4, 48, 13, C.outline);
  p.rect(x + 1, y + 5, 46, 11, top);
  p.rect(x + 1, y + 5, 46, 1, topLit);
  p.rect(x, y + 16, 48, 7, C.outline);
  p.rect(x + 1, y + 16, 46, 6, front);
  p.rect(x + 1, y + 16, 46, 1, lead ? '#6e4a31' : '#d6d0c4');
  // The project this desk works on, as a stripe along its front.
  if (tag) p.rect(x + 1, y + 18, 46, 3, tag);
  p.rect(x + 2, y + 17, 2, 5, C.steel);
  p.rect(x + 44, y + 17, 2, 5, C.steel);

  // Monitor: stand, bezel, and the glass the canvas fills in.
  p.rect(x + 21, y + 4, 6, 4, '#2a2f3a');
  p.rect(x + 18, y + 7, 12, 2, '#1f232c');
  p.rect(x + 14, y - 8, 20, 14, C.outline);
  p.rect(x + 15, y - 7, 18, 12, '#3b4150');
  p.rect(x + 15, y - 7, 18, 1, '#566078');
  p.rect(x + GLASS.dx, y + GLASS.dy, GLASS.w, GLASS.h, '#141a24');

  // Keyboard and mouse.
  p.rect(x + 14, y + 10, 20, 4, C.outline);
  p.rect(x + 15, y + 10, 18, 3, '#d9dee6');
  for (let k = 16; k < 32; k += 2) p.px(x + k, y + 11, '#a7b0bf');
  p.rect(x + 36, y + 10, 3, 4, C.outline);
  p.rect(x + 36, y + 10, 2, 3, '#d9dee6');

  // A little of someone's life on the desk, different from desk to desk.
  const n = hashOf(key);
  if (n > 0.3) {
    p.rect(x + 41, y + 6, 5, 5, C.outline);
    p.rect(x + 41, y + 6, 4, 4, n > 0.65 ? '#e9e3d6' : '#c0504d');
    p.px(x + 45, y + 7, C.outline);
  }
  p.rect(x + 3, y + 6, 9, 7, '#d4cfc4');
  p.rect(x + 4, y + 6, 8, 6, '#f4f1e8');
  p.rect(x + 5, y + 8, 5, 1, '#b9b3a6');
  p.rect(x + 5, y + 10, 4, 1, '#b9b3a6');
  if (n < 0.5) {
    p.rect(x + 2, y - 2, 6, 7, C.outline);
    p.rect(x + 3, y - 1, 4, 5, C.pot);
    p.disc(x + 5, y - 4, 3, C.leaf);
  }
}

function hashOf(key: string): number {
  return hash(`desk:${key}`);
}
