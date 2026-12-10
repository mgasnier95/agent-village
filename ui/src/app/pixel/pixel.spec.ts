/**
 * The map's logic, tested away from the canvas.
 *
 * Rendering cannot be asserted here, but the three things that break a map
 * can: a camera that escapes the world, a layout that moves on its own, and a
 * click that lands on the wrong character.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_SCALE,
  MIN_SCALE,
  centreOn,
  clamp,
  clampScale,
  fitScale,
  viewAt,
  zoomTo,
} from './camera';
import { MANAGER_COLOR, PROJECT_COLORS, agentAt, boardAt, districtAt, hash, islandAt, layout, screenAt, teamOf } from './layout';
import { TILE } from './sprites';
import type { Manager, Project, Society, Subagent } from '../protocol';

const VIEW = { width: 400, height: 300 };
const WORLD = { width: 1000, height: 800 };

describe('la caméra', () => {
  it('garde le centre de l’écran au-dessus du monde', () => {
    expect(clamp({ x: -9999, y: -9999 }, VIEW, WORLD)).toEqual({ x: -200, y: -150 });
    expect(clamp({ x: 9999, y: 9999 }, VIEW, WORLD)).toEqual({ x: 800, y: 650 });
  });

  it('laisse bouger sur un axe même quand le monde tient dans la fenêtre', () => {
    // The strict clamp froze this axis: no sideways drag until zoomed right in.
    const small = { width: 200, height: 100 };
    const a = clamp({ x: -150, y: -120 }, VIEW, small);
    const b = clamp({ x: 0, y: 0 }, VIEW, small);
    expect(a).toEqual({ x: -150, y: -120 });
    expect(b).toEqual({ x: 0, y: -50 });
  });

  it('centre le monde au cadrage', () => {
    const small = { width: 200, height: 100 };
    expect(centreOn({ x: 100, y: 50 }, VIEW, small)).toEqual({ x: -100, y: -100 });
  });

  it('centre sur un point', () => {
    expect(centreOn({ x: 500, y: 400 }, VIEW, WORLD)).toEqual({ x: 300, y: 250 });
  });
});

// ----------------------------------------------------------------- zoom

/** The camera works in world pixels; the zoom takes the screen rectangle. */
const SCREEN = { width: 1200, height: 900 };

describe('le zoom', () => {
  it('reste entre les bornes', () => {
    expect(clampScale(999)).toBe(MAX_SCALE);
    expect(clampScale(0.0001)).toBe(MIN_SCALE);
    expect(clampScale(2)).toBe(2);
  });

  it('un zoom couvre moins de monde', () => {
    expect(viewAt(SCREEN, 3)).toEqual({ width: 400, height: 300 });
    expect(viewAt(SCREEN, 1).width).toBeGreaterThan(viewAt(SCREEN, 3).width);
  });

  /*
   * The whole point of anchoring: zoom around the centre instead and whatever
   * you pointed at slides away as you close in on it.
   */
  it('laisse le point sous le curseur exactement où il est', () => {
    const world = { width: 4000, height: 3000 };
    const cam = { x: 500, y: 400 };
    const anchor = { x: 300, y: 200 };
    const before = { x: cam.x + anchor.x / 2, y: cam.y + anchor.y / 2 };

    const after = zoomTo(cam, 2, 4, anchor, SCREEN, world);
    expect(after.scale).toBe(4);
    expect(after.cam.x + anchor.x / after.scale).toBeCloseTo(before.x);
    expect(after.cam.y + anchor.y / after.scale).toBeCloseTo(before.y);
  });

  it('ne laisse pas le zoom arrière sortir du monde', () => {
    const world = { width: 900, height: 700 };
    const out = zoomTo({ x: 0, y: 0 }, 3, 0.5, { x: 0, y: 0 }, SCREEN, world);
    // Zoomed out past the world's size, the village still stays on screen.
    expect(out.cam).toEqual(clamp(out.cam, viewAt(SCREEN, out.scale), world));
  });

  it('borne aussi le zoom demandé', () => {
    expect(zoomTo({ x: 0, y: 0 }, 3, 50, { x: 0, y: 0 }, SCREEN, WORLD).scale).toBe(MAX_SCALE);
    expect(zoomTo({ x: 0, y: 0 }, 3, 0, { x: 0, y: 0 }, SCREEN, WORLD).scale).toBe(MIN_SCALE);
  });

  it('cadre le village entier', () => {
    // A world twice as wide as the screen has to be halved to fit.
    const wide = { width: 2400, height: 900 };
    expect(fitScale(SCREEN, wide, 0)).toBeCloseTo(0.5);
    // And the tighter of the two axes is the one that decides.
    const tall = { width: 1200, height: 1800 };
    expect(fitScale(SCREEN, tall, 0)).toBeCloseTo(0.5);
  });

  /*
   * The floor wins over the fit. A village too large to show at MIN_SCALE is
   * shown at MIN_SCALE and panned, rather than at a zoom where a character is
   * a single pixel — at which point "seeing the whole village" is a lie.
   */
  it('ne descend pas sous la borne pour cadrer un monde énorme', () => {
    expect(fitScale(SCREEN, { width: 40000, height: 30000 })).toBe(MIN_SCALE);
  });

  it('un monde cadré tient dans la fenêtre', () => {
    const world = { width: 3000, height: 2000 };
    const scale = fitScale(SCREEN, world);
    expect(world.width * scale).toBeLessThanOrEqual(SCREEN.width);
    expect(world.height * scale).toBeLessThanOrEqual(SCREEN.height);
  });
});

// ---------------------------------------------------------------- layout

function subagent(id: string): Subagent {
  return {
    id,
    name: `sub ${id}`,
    description: '',
    agentType: 'agent',
    model: 'opus',
    color: 'green',
    state: 'working',
    action: null,
    ageMs: 1,
    blocker: null,
  };
}

function project(id: string): Project {
  return { id, name: id, repoPath: `C:/Projets/${id}`, origin: null, defaultBranch: 'main', rules: '', agents: [], skills: [] };
}

/** A member. `projectId` null makes a coordinating manager. */
function member(
  id: string,
  opts: { role?: Manager['role']; projectId?: string | null; missionId?: string; subs?: Subagent[] } = {},
): Manager {
  const role = opts.role ?? 'dev';
  return {
    id,
    role,
    missionId: opts.missionId ?? 'mi',
    projectId: opts.projectId === undefined ? (role === 'dev' ? 'front' : null) : opts.projectId,
    projectName: opts.projectId ?? null,
    folder: opts.projectId ?? null,
    sessionId: `s-${id}`,
    title: `mission ${id}`,
    mission: `mission ${id}`,
    branch: `village/${opts.missionId ?? 'mi'}`,
    worktreePath: `C:/av/m/${id}`,
    model: 'opus',
    state: 'working',
    action: null,
    ageMs: 1,
    blocker: null,
    color: 'blue',
    driveable: true,
    subagents: opts.subs ?? [],
  };
}

const dev = (id: string, projectId: string, missionId = 'mi', subs: Subagent[] = []) =>
  member(id, { role: 'dev', projectId, missionId, subs });
const coordinator = (id: string, missionId = 'mi') => member(id, { role: 'manager', projectId: null, missionId });

function society(id: string, projects: Project[], managers: Manager[] = []): Society {
  return { id, name: id, managed: true, projects, missions: [], managers };
}

describe('la disposition du village', () => {
  /*
   * The daemon rebuilds and resends the world once a second. If placement
   * depended on anything but the data, the village would shuffle itself at
   * 1 Hz — which is worse than not moving at all.
   */
  it('est déterministe : deux calculs identiques donnent la même carte', () => {
    const build = () =>
      layout([society('a', [project('front')], [coordinator('m1'), dev('d1', 'front', 'mi', [subagent('s1')])])]);
    expect(JSON.stringify(build())).toBe(JSON.stringify(build()));
  });

  it('le hash est stable et borné', () => {
    expect(hash('abc')).toBe(hash('abc'));
    expect(hash('abc')).not.toBe(hash('abd'));
    expect(hash('abc')).toBeGreaterThanOrEqual(0);
    expect(hash('abc')).toBeLessThanOrEqual(1);
  });

  it('un plateau par société, chaque projet au mur du fond', () => {
    const map = layout([
      society('uhike', [project('front'), project('back')]),
      society('perso', [project('blog')]),
    ]);
    expect(map.districts.map((d) => d.id)).toEqual(['uhike', 'perso']);
    expect(map.projects.map((o) => o.id)).toEqual(['front', 'back', 'blog']);
    expect(map.projects.map((o) => o.societyId)).toEqual(['uhike', 'uhike', 'perso']);
    const d = map.districts[0];
    for (const o of d.projects) expect(o.y).toBe(d.y);
  });

  it('un îlot par mission : le manager en tête, puis ses devs', () => {
    const map = layout([
      society('s', [project('front'), project('back')], [
        dev('d2', 'back'),
        coordinator('m1'),
        dev('d1', 'front'),
        coordinator('m2', 'other'),
        dev('d3', 'front', 'other'),
      ]),
    ]);
    expect(map.islands.map((o) => o.id)).toEqual(['mi', 'other']);
    expect(map.islands[0].agents.map((a) => a.managerId)).toEqual(['m1', 'd1', 'd2']);
    expect(map.islands[1].agents.map((a) => a.managerId)).toEqual(['m2', 'd3']);
  });

  it('nomme l’îlot par le texte de la mission', () => {
    const s = society('s', [project('front')], [coordinator('m1'), dev('d1', 'front')]);
    s.missions = [{ id: 'mi', text: 'Refaire le paiement', branch: 'b', dir: 'd', legacy: false, projects: [] }];
    expect(layout([s]).islands[0].name).toBe('Refaire le paiement');
  });

  it('préfère le titre de la mission à sa consigne', () => {
    const s = society('s', [project('front')], [coordinator('m1'), dev('d1', 'front')]);
    s.missions = [{ id: 'mi', title: 'Paiement', text: '#12 — Refaire le paiement\n\nLongue description…', branch: 'b', dir: 'd', legacy: false, projects: [] }];
    expect(layout([s]).islands[0].name).toBe('Paiement');
    s.missions[0].title = '';
    expect(layout([s]).islands[0].name).toBe('#12 — Refaire le paiement');
  });

  it('le projet de chaque dev se voit sur son poste, dans la couleur du projet', () => {
    const map = layout([
      society('s', [project('front'), project('back')], [coordinator('m1'), dev('d1', 'front'), dev('d2', 'back')]),
    ]);
    const [m, d1, d2] = map.islands[0].desks;
    expect(m.projectName).toBeNull();
    expect(m.color).toBeNull();
    expect([d1.projectName, d1.color]).toEqual(['front', PROJECT_COLORS[0]]);
    expect([d2.projectName, d2.color]).toEqual(['back', PROJECT_COLORS[1]]);
    expect(map.projects.map((o) => o.color)).toEqual([PROJECT_COLORS[0], PROJECT_COLORS[1]]);
    const agents = map.islands[0].agents;
    expect(agents.map((a) => a.color)).toEqual([MANAGER_COLOR, PROJECT_COLORS[0], PROJECT_COLORS[1]]);
  });

  /*
   * A manager migrated from the one-repository model codes in its project:
   * its desk carries that project, like a dev's.
   */
  it('un manager hérité porte la couleur de son projet', () => {
    const legacy = member('old', { role: 'manager', projectId: 'front', missionId: 'old' });
    const map = layout([society('s', [project('front')], [legacy])]);
    expect(map.islands[0].desks[0].projectName).toBe('front');
    expect(map.islands[0].agents[0].color).toBe(PROJECT_COLORS[0]);
  });

  it('garde les îlots et les projets à l’intérieur du plateau, et chacun à sa place', () => {
    const map = layout([
      society(
        's',
        [project('a'), project('b'), project('c'), project('d')],
        [coordinator('m1'), coordinator('m2', 'mj'), coordinator('m3', 'mk'), ...['a', 'b', 'c', 'd'].map((p) => dev(`d${p}`, p, 'mi', [subagent(`s${p}`)]))],
      ),
    ]);
    const d = map.districts[0];
    const within = (r: { x: number; y: number; w?: number; h?: number }, o: { x: number; y: number; w: number; h: number }) => {
      expect(r.x).toBeGreaterThanOrEqual(o.x);
      expect(r.y).toBeGreaterThanOrEqual(o.y);
      expect(r.x + (r.w ?? 0)).toBeLessThanOrEqual(o.x + o.w);
      expect(r.y + (r.h ?? 0)).toBeLessThanOrEqual(o.y + o.h);
    };
    for (const o of map.islands) within(o, d);
    for (const o of map.projects) within(o, d);
    within(d.front, d);
    for (const o of map.islands) for (const a of o.agents) within({ x: a.x, y: a.y, w: TILE, h: TILE }, o);
  });

  it('agrandit l’îlot quand l’équipe grandit, sur une deuxième rangée au-delà de cinq', () => {
    const team = (n: number) =>
      layout([society('s', [project('front')], [coordinator('m'), ...Array.from({ length: n }, (_, i) => dev(`d${i}`, 'front'))])])
        .islands[0];
    expect(team(3).w).toBeGreaterThan(team(1).w);
    expect(team(6).h).toBeGreaterThan(team(3).h);
  });

  it('ni les îlots ni les plateaux ne se chevauchent', () => {
    const map = layout(
      ['a', 'b', 'c'].map((n) =>
        society(
          n,
          [project(`${n}1`), project(`${n}2`)],
          ['x', 'y', 'z'].flatMap((m) => [coordinator(`${n}${m}`, `${n}${m}`), dev(`${n}${m}d`, `${n}1`, `${n}${m}`)]),
        ),
      ),
    );
    const apart = (A: { x: number; y: number; w: number; h: number }, B: typeof A) =>
      A.x + A.w <= B.x || B.x + B.w <= A.x || A.y + A.h <= B.y || B.y + B.h <= A.y;
    expect(map.islands.length).toBe(9);
    for (let i = 0; i < map.islands.length; i++)
      for (let j = i + 1; j < map.islands.length; j++) expect(apart(map.islands[i], map.islands[j])).toBe(true);
    for (let i = 0; i < map.districts.length; i++)
      for (let j = i + 1; j < map.districts.length; j++) expect(apart(map.districts[i], map.districts[j])).toBe(true);
  });

  it('le tableau des tickets est au mur du fond, sans toucher aux projets', () => {
    for (const n of [0, 1, 4, 7]) {
      const map = layout([society('s', Array.from({ length: n }, (_, i) => project(`p${i}`)))]);
      const d = map.districts[0];
      expect(d.board.y).toBe(d.y);
      expect(d.board.x).toBeGreaterThan(d.x);
      for (const p of d.projects) expect(d.board.x + d.board.w).toBeLessThanOrEqual(p.x);
      expect(boardAt(map, { x: d.board.x + 4, y: d.board.y + 4 })?.id).toBe('s');
      expect(boardAt(map, { x: d.x + d.w / 2, y: d.y + d.h - 4 })).toBeNull();
    }
  });

  it('une société sans mission garde son plateau et ses projets', () => {
    const map = layout([society('vide', [project('front')]), society('rien', [])]);
    expect(map.islands.length).toBe(0);
    expect(map.projects.map((o) => o.id)).toEqual(['front']);
    expect(map.districts[1].w).toBeGreaterThan(0);
    expect(map.districts[1].front.h).toBeGreaterThan(0);
  });

  it('ne place ni bureau ni personnage pour les sous-agents', () => {
    const map = layout([society('s', [project('front')], [dev('d1', 'front', 'mi', [subagent('s1'), subagent('s2')])])]);
    expect(map.islands[0].agents.length).toBe(1);
    expect(map.islands[0].agents[0].managerId).toBe('d1');
  });

  it('nomme un dev par son projet', () => {
    const map = layout([society('s', [project('front')], [dev('d1', 'front')])]);
    expect(map.islands[0].agents[0].name).toBe('dev front');
  });

  it('relie une équipe : le manager et ses devs, pas ceux d’une autre mission', () => {
    const map = layout([
      society('s', [project('front'), project('back')], [
        coordinator('m1', 'mi'),
        dev('d1', 'front', 'mi'),
        dev('d2', 'back', 'mi'),
        coordinator('m2', 'other'),
      ]),
    ]);
    expect(teamOf(map, 'mi').map((a) => a.managerId).sort()).toEqual(['d1', 'd2', 'm1']);
    expect(teamOf(map, null)).toEqual([]);
  });

  it('marque l’îlot et le plateau bloqués quand un de leurs agents l’est', () => {
    const d = dev('d1', 'front');
    d.blocker = { kind: 'permission', label: 'curl *', hash: 'h' };
    const map = layout([society('s', [project('front')], [d, coordinator('m2', 'other')])]);
    expect(map.islands.find((o) => o.id === 'mi')!.blocked).toBe(true);
    expect(map.islands.find((o) => o.id === 'other')!.blocked).toBe(false);
    expect(map.districts[0].blocked).toBe(true);
    expect(layout([society('s', [project('front')], [dev('d2', 'front')])]).districts[0].blocked).toBe(false);
  });
});

describe('les écrans du village', () => {
  /*
   * Two kinds, and the difference is the point: the one on the back wall
   * runs the repository, the one at a desk runs THAT worktree — what this
   * dev built, which is the thing worth comparing.
   */
  it('donne un écran à chaque projet et un à chaque dev, aucun au manager qui coordonne', () => {
    const map = layout([society('s', [project('front'), project('back')], [coordinator('m1'), dev('d1', 'front')])]);
    expect(map.screens.filter((s) => s.kind === 'project').map((s) => s.projectId)).toEqual(['front', 'back']);
    expect(map.screens.filter((s) => s.kind === 'desk').map((s) => s.managerId)).toEqual(['d1']);
  });

  it('la clé est celle que le daemon utilise', () => {
    const map = layout([society('s', [project('front')], [dev('d1', 'front')])]);
    expect(map.screens.find((s) => s.kind === 'desk')!.key).toBe('d1');
    expect(map.screens.find((s) => s.kind === 'project')!.key).toBe('proj:front');
  });

  it('les écrans de poste restent sur leur îlot', () => {
    const map = layout([
      society('s', [project('front')], [coordinator('m'), ...['a', 'b', 'c', 'd', 'e', 'f'].map((n) => dev(`d${n}`, 'front'))]),
    ]);
    const island = map.islands[0];
    for (const s of map.screens.filter((x) => x.kind === 'desk')) {
      expect(s.x).toBeGreaterThanOrEqual(island.x);
      expect(s.y).toBeGreaterThanOrEqual(island.y);
      expect(s.x + TILE).toBeLessThanOrEqual(island.x + island.w);
      expect(s.y + TILE).toBeLessThanOrEqual(island.y + island.h);
    }
  });

  it('ne recouvre pas le personnage assis devant', () => {
    const map = layout([society('s', [project('front')], [dev('d1', 'front', 'mi', [subagent('s1'), subagent('s2')])])]);
    const screen = map.screens.find((s) => s.kind === 'desk')!;
    expect(agentAt(map, { x: screen.x + 2, y: screen.y + 2 })).toBeNull();
  });

  it('trouve l’écran sous le point, et rien ailleurs', () => {
    const map = layout([society('s', [project('front')], [dev('d1', 'front')])]);
    const screen = map.screens.find((s) => s.kind === 'desk')!;
    expect(screenAt(map, { x: screen.x + 3, y: screen.y + 3 })?.key).toBe('d1');
    expect(screenAt(map, { x: screen.x - 40, y: screen.y - 40 })).toBeNull();
  });

  it('l’écran d’un projet est sur le mur du fond, au-dessus de son nom', () => {
    const map = layout([society('s', [project('front')], [dev('d1', 'front')])]);
    const screen = map.screens.find((x) => x.kind === 'project')!;
    const spot = map.projects[0];
    expect(screen.x).toBeGreaterThanOrEqual(spot.x);
    expect(screen.x + TILE).toBeLessThanOrEqual(spot.x + spot.w);
    expect(screen.y).toBeLessThan(map.islands[0].y);
    expect(screenAt(map, { x: screen.x + 3, y: screen.y + 3 })?.key).toBe('proj:front');
  });
});

describe('le clic sur la carte', () => {
  const map = layout([society('s', [project('front')], [coordinator('m1'), dev('d1', 'front', 'mi', [subagent('s1')])])]);
  const m1 = map.islands[0].agents[0];
  const d1 = map.islands[0].agents[1];

  it('trouve le personnage sous le point, manager comme dev', () => {
    expect(agentAt(map, { x: d1.x + 2, y: d1.y + 2 })?.managerId).toBe('d1');
    expect(agentAt(map, { x: m1.x + 2, y: m1.y + 2 })?.managerId).toBe('m1');
  });

  it('ne trouve rien sur le plancher vide', () => {
    expect(agentAt(map, { x: d1.x - 200, y: d1.y - 200 })).toBeNull();
  });

  it('respecte la taille : un membre a une zone plus large', () => {
    expect(agentAt(map, { x: d1.x + TILE * 1.4, y: d1.y + TILE * 1.4 })?.id).toBe(d1.id);
  });

  it('le coin café appartient au plateau de sa société, hors de tout îlot', () => {
    const f = map.districts[0].front;
    expect(districtAt(map, { x: f.x + 2, y: f.y + f.h - 2 })?.id).toBe('s');
    expect(islandAt(map, { x: f.x + 2, y: f.y + f.h - 2 })).toBeNull();
    expect(islandAt(map, { x: d1.x + 2, y: d1.y + 2 })?.id).toBe('mi');
  });
});
