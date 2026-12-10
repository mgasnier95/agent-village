/**
 * Where everything stands on the map (rfc-societes-multi-projets §5).
 *
 * A society is ONE open-plan floor. Its teams sit together: each MISSION is
 * an island of desks — the manager at the head, then one dev per project —
 * because a mission is the unit you drive and wait on. A dev's project is a
 * property of their desk (its colour and its label), not a room they sit in.
 *
 * The projects themselves hang on the back wall: one screen each, in the
 * project's colour, with its name below. That is the legend for the desk
 * colours, and where a project's own preview is started. At the left end of
 * that wall, the ticket board: where missions come from.
 *
 * Laid out *deterministically*: the daemon resends the world every second,
 * so anything that depended on chance would reshuffle the village at 1 Hz.
 */
import { TILE } from './sprites';
import type { Manager, Project, Society } from '../protocol';

/** Floor geometry, in tiles. */
export const WALL = 1;
/** One seat at an island: desk, chair, and the label below. */
export const SEAT_W = 4;
export const SEAT_H = 6;
/** Seats in a row before an island grows a second row. */
export const SEATS_PER_ROW = 5;
/** The island's header: the mission's name above its desks. */
export const ISLAND_HEAD = 1;
/** Islands side by side on a floor before a new row starts. */
export const ISLANDS_PER_ROW = 2;
/** Between two islands. */
export const ISLAND_GAP = 2;
/** One project's place on the back wall. */
export const PROJECT_W = 5;
/** The ticket board, at the left end of the back wall. */
export const BOARD_W = 3;
/** The wall, the row of project names below it, and a walkway. */
export const BACK = 3;
/** The coffee corner and the entrance at the front of the floor. */
export const FRONT = 4;
/** Floors side by side before a new row starts. */
export const DISTRICTS_PER_ROW = 2;
/** Space between floors, and round the edge of the map. */
export const GAP = 3;
/** A floor is never narrower than this, so an empty one still reads as an office. */
export const MIN_FLOOR_W = 22;

/**
 * Project colours, by position in the society: distinct within a floor.
 * No amber — everywhere in this village amber means an agent wants you.
 */
export const PROJECT_COLORS = ['#5b9dff', '#4ec98a', '#a78bfa', '#f472b6', '#3fc9d4', '#e6c34a', '#f4836f', '#9aa7bd'];
/** A coordinating manager wears the suit, not a project's colour. */
export const MANAGER_COLOR = '#34405a';

export interface AgentSpot {
  id: string;
  /** The member at this spot: clicking it opens that member's terminal. */
  managerId: string;
  /** The mission: hovering one member draws its whole team. */
  missionId: string | null;
  role: 'manager' | 'dev';
  name: string;
  state: string;
  /** Shirt colour: the project's for a dev, the suit for a manager. */
  color: string;
  blocked: boolean;
  big: boolean;
  driveable: boolean;
  x: number;
  y: number;
}

export interface DeskSpot {
  key: string;
  branch: string;
  /** What the desk is tagged with: its project, or nothing for a coordinator. */
  projectId: string | null;
  projectName: string | null;
  color: string | null;
  role: 'manager' | 'dev';
  x: number;
  y: number;
}

/**
 * A screen you can look at a project on.
 *
 * The one on the back wall runs the REPOSITORY as it is on disk; the one at
 * a desk runs THAT WORKTREE — what this dev has built.
 */
export interface ScreenSpot {
  /** The preview key the daemon uses: a member id, or `proj:<projectId>`. */
  key: string;
  kind: 'project' | 'desk';
  managerId: string | null;
  projectId: string | null;
  societyId: string | null;
  label: string;
  x: number;
  y: number;
}

/** A project on the back wall: its screen, colour and name. */
export interface ProjectSpot {
  id: string;
  societyId: string;
  name: string;
  color: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A mission's island of desks. */
export interface Island {
  /** The mission id. */
  id: string;
  societyId: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  desks: DeskSpot[];
  agents: AgentSpot[];
  blocked: boolean;
  /** The mission has finished: its whole team is done, the user's turn. */
  done: boolean;
}

/** A society's floor. */
export interface District {
  /** The society id. */
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  projects: ProjectSpot[];
  islands: Island[];
  /** The ticket board on the back wall: click it to start a mission from a ticket. */
  board: { x: number; y: number; w: number; h: number };
  /** The front of the floor: coffee corner, sofa, entrance. */
  front: { x: number; y: number; w: number; h: number };
  blocked: boolean;
}

export interface MapLayout {
  width: number;
  height: number;
  districts: District[];
  /** Every island, flat: drawing and hit-testing walk this once. */
  islands: Island[];
  /** Every project on every back wall, flat. */
  projects: ProjectSpot[];
  /** Every screen on the map, flat: hit-testing walks this once. */
  screens: ScreenSpot[];
}

/** Stable pseudo-random from a string, so decoration never moves. */
export function hash(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

const px = (tiles: number) => tiles * TILE;

/** What a member is called on the map. A dev is known by its project. */
export function memberName(m: Manager): string {
  if (m.role === 'dev') return `dev ${m.projectName ?? m.folder ?? ''}`.trim();
  return m.title ?? m.mission ?? m.sessionId.slice(0, 8);
}

/** What a mission is called: its title, or the first line of its brief. */
export function missionTitle(m: { title?: string; text: string }): string {
  return (m.title ?? '').trim() || m.text.split('\n')[0].trim();
}

/** The colour a project gets on its floor. */
export function projectColor(society: Society, projectId: string | null): string | null {
  if (!projectId) return null;
  const i = (society.projects ?? []).findIndex((p) => p.id === projectId);
  return PROJECT_COLORS[(i < 0 ? 0 : i) % PROJECT_COLORS.length];
}

/** A manager who coordinates rather than codes in one project. */
const coordinates = (m: Manager) => m.role === 'manager' && !m.projectId;

/** Each mission's team, manager first, then its devs in project order. */
function teams(society: Society): { id: string; name: string; members: Manager[] }[] {
  const order = new Map((society.projects ?? []).map((p, i) => [p.id, i]));
  const missions = new Map((society.missions ?? []).map((m) => [m.id, m]));
  const groups = new Map<string, Manager[]>();
  for (const m of society.managers) {
    const key = m.missionId || m.id;
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }
  /*
   * A fixed order: the missions in the order they were created, then any
   * loose member by id. Never the members' own order, which follows who was
   * active last and made two busy teams swap places at every tick.
   */
  const rank = new Map((society.missions ?? []).map((m, i) => [m.id, i]));
  const entries = [...groups.entries()].sort(
    ([a], [b]) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity) || a.localeCompare(b),
  );
  return entries.map(([id, members]) => {
    members.sort((a, b) => {
      const ra = a.role === 'manager' ? 0 : 1;
      const rb = b.role === 'manager' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      return (order.get(a.projectId ?? '') ?? 99) - (order.get(b.projectId ?? '') ?? 99) || a.id.localeCompare(b.id);
    });
    const lead = members.find((m) => m.role === 'manager') ?? members[0];
    const mission = missions.get(id);
    return { id, name: (mission && missionTitle(mission)) || lead.title || lead.mission || 'mission', members };
  });
}

/** An island's size in tiles, grown to fit its seats. */
export function islandTiles(seats: number): { w: number; h: number } {
  const cols = Math.max(1, Math.min(SEATS_PER_ROW, seats));
  const rows = Math.max(1, Math.ceil(seats / SEATS_PER_ROW));
  return { w: cols * SEAT_W + 1, h: ISLAND_HEAD + rows * SEAT_H };
}

/** A floor's size before placement. */
function measure(society: Society) {
  const groups = teams(society).map((t) => ({ ...t, dim: islandTiles(t.members.length) }));
  const rows: (typeof groups)[] = [];
  for (let i = 0; i < groups.length; i += ISLANDS_PER_ROW) rows.push(groups.slice(i, i + ISLANDS_PER_ROW));
  const rowDims = rows.map((r) => ({
    w: r.reduce((n, g) => n + g.dim.w, 0) + ISLAND_GAP * Math.max(0, r.length - 1),
    h: Math.max(...r.map((g) => g.dim.h)),
  }));
  const islandsW = Math.max(0, ...rowDims.map((d) => d.w));
  const islandsH = rowDims.reduce((n, d) => n + d.h, 0) + ISLAND_GAP * Math.max(0, rowDims.length - 1);
  const projectsW = (society.projects ?? []).length * PROJECT_W;
  // The projects are centred: room for the board on either side keeps them clear of it.
  const inner = Math.max(MIN_FLOOR_W - WALL * 2, islandsW + 2, projectsW + 2 * (BOARD_W + 2));
  return {
    rows,
    rowDims,
    inner,
    w: inner + WALL * 2,
    h: BACK + Math.max(islandsH, SEAT_H) + 1 + FRONT,
  };
}

export function layout(societies: Society[]): MapLayout {
  const districts: District[] = [];
  const islands: Island[] = [];
  const projects: ProjectSpot[] = [];
  const screens: ScreenSpot[] = [];

  const sized = societies.map((s) => ({ society: s, m: measure(s) }));
  const gridRows: (typeof sized)[] = [];
  for (let i = 0; i < sized.length; i += DISTRICTS_PER_ROW) gridRows.push(sized.slice(i, i + DISTRICTS_PER_ROW));

  let cursorY = GAP;
  let widest = 0;

  for (const row of gridRows) {
    const rowH = Math.max(...row.map((r) => r.m.h));
    let cursorX = GAP;

    for (const { society, m } of row) {
      const dx = px(cursorX);
      const dy = px(cursorY);
      const floorProjects: ProjectSpot[] = [];
      const floorIslands: Island[] = [];
      let floorBlocked = false;

      // The back wall: one place per project, centred along it.
      const list = society.projects ?? [];
      const startX = cursorX + WALL + Math.floor((m.inner - list.length * PROJECT_W) / 2);
      list.forEach((p: Project, i) => {
        const spot: ProjectSpot = {
          id: p.id,
          societyId: society.id,
          name: p.name,
          color: PROJECT_COLORS[i % PROJECT_COLORS.length],
          x: px(startX + i * PROJECT_W),
          y: dy,
          w: px(PROJECT_W),
          h: px(BACK - 1),
        };
        floorProjects.push(spot);
        screens.push({
          key: `proj:${p.id}`,
          kind: 'project',
          managerId: null,
          projectId: p.id,
          societyId: society.id,
          label: p.name,
          x: spot.x + px(PROJECT_W / 2) - TILE / 2,
          y: dy + 1,
        });
      });

      // The islands, centred on the floor, row by row.
      let iy = cursorY + BACK;
      m.rows.forEach((teamRow, ri) => {
        let ix = cursorX + WALL + Math.floor((m.inner - m.rowDims[ri].w) / 2);
        for (const team of teamRow) {
          const island: Island = {
            id: team.id,
            societyId: society.id,
            name: team.name,
            x: px(ix),
            y: px(iy),
            w: px(team.dim.w),
            h: px(team.dim.h),
            desks: [],
            agents: [],
            blocked: false,
            done: team.members.some((m) => m.missionDone),
          };
          team.members.forEach((member, si) => {
            const col = si % SEATS_PER_ROW;
            const srow = Math.floor(si / SEATS_PER_ROW);
            const sx = island.x + px(0.5 + col * SEAT_W);
            const sy = island.y + px(ISLAND_HEAD + srow * SEAT_H) + 10;
            const lead = coordinates(member);
            const color = lead ? MANAGER_COLOR : (projectColor(society, member.projectId) ?? MANAGER_COLOR);
            const role = member.role === 'dev' ? 'dev' : 'manager';
            island.desks.push({
              key: member.id,
              branch: member.branch ?? 'sans branche',
              projectId: member.projectId,
              projectName: lead ? null : (member.projectName ?? member.folder ?? null),
              color: lead ? null : color,
              role,
              x: sx,
              y: sy,
            });
            island.agents.push({
              id: `m:${member.id}`,
              managerId: member.id,
              missionId: member.missionId || null,
              role,
              name: memberName(member),
              state: member.state,
              color,
              blocked: Boolean(member.blocker),
              big: true,
              driveable: member.driveable,
              // Seated in front of the desk, back to us, facing the monitor.
              x: sx + px(0.75),
              y: sy + px(1),
            });
            island.blocked ||= Boolean(member.blocker) || member.subagents.some((a) => a.blocker);
            // Whoever codes in a worktree gets its monitor as a screen.
            if (!lead) {
              screens.push({
                key: member.id,
                kind: 'desk',
                managerId: member.id,
                projectId: member.projectId,
                societyId: society.id,
                label: memberName(member),
                x: sx + px(1),
                y: sy - px(0.5),
              });
            }
          });
          floorBlocked ||= island.blocked;
          floorIslands.push(island);
          ix += team.dim.w + ISLAND_GAP;
        }
        iy += m.rowDims[ri].h + ISLAND_GAP;
      });

      const h = px(rowH);
      districts.push({
        id: society.id,
        name: society.name,
        x: dx,
        y: dy,
        w: px(m.w),
        h,
        projects: floorProjects,
        islands: floorIslands,
        board: { x: dx + px(WALL + 1), y: dy, w: px(BOARD_W), h: px(BACK - 1) },
        front: { x: dx + px(WALL), y: dy + h - px(FRONT), w: px(m.inner), h: px(FRONT - WALL) },
        blocked: floorBlocked,
      });
      islands.push(...floorIslands);
      projects.push(...floorProjects);

      cursorX += m.w + GAP;
      widest = Math.max(widest, cursorX);
    }
    cursorY += rowH + GAP;
  }

  return {
    width: px(Math.max(widest, 1) + GAP),
    height: px(cursorY + GAP),
    districts,
    islands,
    projects,
    screens,
  };
}

/**
 * Which screen is under a world point.
 *
 * Checked BEFORE agents by the canvas: a monitor sits just above its agent,
 * and clicking the glass has to mean the screen.
 */
export function screenAt(map: MapLayout, point: { x: number; y: number }, size = TILE): ScreenSpot | null {
  for (const s of map.screens) {
    if (point.x >= s.x && point.x <= s.x + size && point.y >= s.y && point.y <= s.y + size) return s;
  }
  return null;
}

const inside = (r: { x: number; y: number; w: number; h: number }, p: { x: number; y: number }) =>
  p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;

/** Which mission island is under a world point. */
export function islandAt(map: MapLayout, point: { x: number; y: number }): Island | null {
  return map.islands.find((o) => inside(o, point)) ?? null;
}

/** Which floor's ticket board is under a point. */
export function boardAt(map: MapLayout, point: { x: number; y: number }): District | null {
  return map.districts.find((d) => inside(d.board, point)) ?? null;
}

/** Which society's floor is under a point. */
export function districtAt(map: MapLayout, point: { x: number; y: number }): District | null {
  return map.districts.find((d) => inside(d, point)) ?? null;
}

/** Every character on the map, in draw order. */
export function allAgents(map: MapLayout): AgentSpot[] {
  return map.islands.flatMap((o) => o.agents);
}

/**
 * Which agent is under a world point.
 *
 * Later entries win, matching draw order: a character drawn on top of another
 * is the one the click belongs to.
 */
export function agentAt(map: MapLayout, point: { x: number; y: number }, size = TILE): AgentSpot | null {
  let hit: AgentSpot | null = null;
  for (const a of allAgents(map)) {
    const w = a.big ? size * 1.5 : size;
    if (point.x >= a.x && point.x <= a.x + w && point.y >= a.y && point.y <= a.y + w) hit = a;
  }
  return hit;
}

/** The members of one mission, for drawing the team when one is hovered. */
export function teamOf(map: MapLayout, missionId: string | null): AgentSpot[] {
  if (!missionId) return [];
  return allAgents(map).filter((a) => a.big && a.missionId === missionId);
}
