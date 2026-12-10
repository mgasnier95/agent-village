/**
 * World projection — Society → Projects + Missions → Members → Subagents.
 *
 * A member is a manager (coordinating a mission, or a legacy one coding in
 * a single project) or a dev (one project of a mission). They travel in one
 * flat `managers` list per society, each carrying its `role`, `missionId`
 * and `projectId`: everything that drives a session — terminal, shell,
 * preview, diff — treats them alike.
 *
 * Not a persisted object: recomputed from disk on every tick. Societies and
 * managers come from the store; subagents and all live state come from the
 * transcripts, which are the source of truth (RFC §3.2).
 *
 * ONLY WHAT THE APP RUNS. A society is a repository, and what it contains is
 * isolated worktrees, each with the manager doing the work in it. Sessions
 * started outside the app are not part of this projection.
 *
 * They used to be. Claude Code keeps a transcript per session for seven days,
 * so every conversation ever had in a project came back as a character — one
 * project alone contributed seven, all finished and none driveable, burying
 * the managers that were actually working. The first attempt hid them behind
 * a toggle, which only moved the clutter; the honest answer is that they were
 * never part of this model. See the RFC §3.2 amendment.
 */
import { listSessions, readAgent, readSubagentMeta } from '../claude/transcripts.mjs';
import path from 'node:path';
import fs from 'node:fs';

/** Deterministic colour for anything without one of its own. */
export function colorFor(key) {
	const palette = ['blue', 'green', 'orange', 'purple', 'pink', 'cyan', 'red', 'yellow'];
	let h = 0;
	for (let i = 0; i < String(key).length; i++) h = (h * 31 + String(key).charCodeAt(i)) >>> 0;
	return palette[h % palette.length];
}

function readSubagents(dir, now) {
	if (!dir) return [];
	let names;
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out = [];
	for (const f of names) {
		if (!f.endsWith('.jsonl')) continue;
		const jsonl = path.join(dir, f);
		const state = readAgent(jsonl, { isSubagent: true, now });
		if (!state) continue;
		const meta = readSubagentMeta(jsonl.replace(/\.jsonl$/, '.meta.json')) ?? {};
		out.push({
			id: state.agentId,
			name: meta.name ?? state.agentId,
			description: meta.description ?? '',
			agentType: meta.agentType ?? 'agent',
			model: meta.model ?? state.model ?? 'unknown',
			color: meta.color ?? colorFor(state.agentId),
			state: state.state,
			action: state.action,
			ageMs: state.ageMs,
			blocker: state.blocker,
		});
	}
	return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Build the whole village.
 *
 * `ptyBlocks` maps sessionId → blocker label coming from the terminal stream,
 * which is the only place a permission prompt is observable (RFC §3.5).
 */
export function buildWorld({
	db,
	now = Date.now(),
	sinceMs,
	ptyBlocks = new Map(),
	livePtys = null,
} = {}) {
	const sessions = listSessions({ sinceMs, now });
	const societies = [];
	/** sessionId → { society, member, folder, projectName } */
	const bySession = new Map();
	/** memberId → the society entry it lands in */
	const pending = [];

	if (db) {
		for (const s of db.societies()) {
			const projects = db.projectsOf(s.id).map((p) => ({
				id: p.id,
				name: p.name,
				repoPath: p.repoPath,
				origin: p.origin,
				defaultBranch: p.defaultBranch,
				rules: p.rules ?? '',
				// Ids from the procedure library, on top of the free text.
				procedures: db.projectProcedures ? db.projectProcedures(p.id).map((x) => x.id) : [],
				// What this project's devs are hired with.
				agents: db.projectAgents(p.id),
				skills: db.projectSkills(p.id),
			}));
			const projectName = new Map(projects.map((p) => [p.id, p.name]));

			const missions = db.missionsOf(s.id).map((m) => ({
				id: m.id,
				title: m.title ?? '',
				text: m.text,
				branch: m.branch,
				dir: m.dir,
				legacy: m.legacy,
				projects: db.missionProjects(m.id).map((mp) => ({
					projectId: mp.projectId,
					folder: mp.folder,
					name: projectName.get(mp.projectId) ?? mp.folder,
					worktreePath: mp.worktreePath,
				})),
			}));
			const folderOf = new Map();
			for (const m of missions) for (const p of m.projects) folderOf.set(`${m.id}:${p.projectId}`, p.folder);

			const entry = {
				id: s.id,
				name: s.name,
				rules: s.rules ?? '',
				procedures: db.societyProcedures ? db.societyProcedures(s.id).map((x) => x.id) : [],
				managed: true,
				// The templates this society's MANAGERS are hired with, so the hire
				// form offers a short list rather than the whole library.
				agents: db.societyAgents(s.id),
				skills: db.societySkills(s.id),
				projects,
				missions,
				managers: [],
			};
			societies.push(entry);

			for (const m of db.managersOf(s.id)) {
				const info = {
					society: entry,
					member: m,
					folder: m.projectId ? folderOf.get(`${m.missionId}:${m.projectId}`) ?? null : null,
					projectName: m.projectId ? projectName.get(m.projectId) ?? null : null,
				};
				bySession.set(m.sessionId, info);
				pending.push(info);
			}
		}
	}

	const seen = new Set();

	for (const sess of sessions) {
		/*
		 * Only sessions the app started. A society is a group of projects, and
		 * what it contains is missions, each with the members working in them.
		 *
		 * Everything else used to be shown too: Claude Code keeps a transcript
		 * per session for seven days, so every conversation the user had ever had
		 * in a project came back as a character. One project alone contributed
		 * seven of them, all finished, none driveable, and they buried the
		 * managers that were actually working. Hiding them behind a toggle only
		 * moved the clutter — the honest fix is that they were never part of this
		 * model to begin with.
		 */
		const owned = bySession.get(sess.sessionId);
		if (!owned) continue;

		const blockedByPty = ptyBlocks.get(sess.sessionId) ?? false;
		const agent = readAgent(sess.file, { isSubagent: false, blockedByPty, now });
		if (!agent) continue;
		seen.add(owned.member.id);

		const subagents = readSubagents(sess.subagentsDir, now);

		// A member the app owns, with no live terminal, is an orphan: its
		// process died with a previous daemon, but its worktree, branch and
		// transcript all survived. It can be woken with --resume, so it is a
		// distinct state from `idle` — there is something to do about it.
		const m = owned.member;
		const orphaned = livePtys && m.state !== 'preparing' && !livePtys.has(m.id);

		owned.society.managers.push({
			...memberFields(owned),
			sessionId: sess.sessionId,
			title: agent.title ?? null,
			mission: m.mission ?? agent.lastPrompt ?? null,
			model: agent.model,
			state: orphaned ? 'orphan' : m.state === 'preparing' ? 'preparing' : agent.state,
			action: agent.action,
			ageMs: agent.ageMs,
			blocker: agent.blocker,
			// What the relay passes on to the manager, and when the turn ended.
			turnEnded: Boolean(agent.turnEnded),
			lastText: agent.lastText ? clip(agent.lastText, 800) : null,
			lastAt: agent.lastTimestamp ?? null,
			color: colorFor(sess.sessionId),
			driveable: true,
			subagents,
		});
	}

	/*
	 * Members with no transcript yet: being prepared (worktrees, install), or
	 * failed before Claude wrote a line. They are on screen anyway — a hire that
	 * shows nothing for forty seconds reads as a hire that did nothing. One
	 * whose session quit before writing anything stays too, as an orphan the
	 * user can wake: hiding it made a manager look fired when it had only
	 * stopped.
	 */
	for (const info of pending) {
		const m = info.member;
		if (seen.has(m.id)) continue;
		const live = livePtys ? livePtys.has(m.id) : false;
		info.society.managers.push({
			...memberFields(info),
			sessionId: m.sessionId,
			title: null,
			mission: m.mission,
			model: null,
			state:
				m.state === 'preparing' || m.state === 'crashed'
					? m.state
					: live
						? 'thinking'
						: 'orphan',
			action: m.state === 'preparing' ? 'préparation du workspace…' : null,
			ageMs: Math.max(0, now - (m.createdAt ?? now)),
			blocker: null,
			turnEnded: false,
			lastText: null,
			lastAt: null,
			color: colorFor(m.sessionId),
			driveable: m.state !== 'preparing',
			subagents: [],
		});
	}

	for (const s of societies) {
		s.managers.sort((a, b) => a.ageMs - b.ageMs || a.id.localeCompare(b.id));
		markMissionsDone(s.managers);
	}
	// A society you added stays on screen with no managers: that is where the
	// hire button lives, and an empty one is an invitation, not a defect.
	societies.sort((a, b) => a.name.localeCompare(b.name));

	return { now, societies, counts: countStates(societies) };
}

/** States in which a member is still doing something, or cannot be read. */
const NOT_DONE_STATES = new Set(['working', 'blocked', 'preparing', 'crashed', 'orphan']);

/**
 * Has a mission finished, and is it the user's turn?
 *
 * Every member's last turn has ended, nobody is blocked, nobody is stopped,
 * and — when a manager coordinates — the manager ended AFTER its last dev.
 * That last condition covers the relay window: a dev that just finished has
 * not been reported yet, so the manager still has something to do.
 *
 * Sets `missionDone` on every member, so each view can read it off any one.
 */
export function markMissionsDone(members) {
	const byMission = new Map();
	for (const m of members) {
		m.missionDone = false;
		if (!m.missionId) continue;
		const list = byMission.get(m.missionId) ?? [];
		list.push(m);
		byMission.set(m.missionId, list);
	}
	const at = (m) => (m.lastAt ? Date.parse(m.lastAt) || 0 : 0);
	for (const list of byMission.values()) {
		const settled = list.every((m) => m.turnEnded && !m.blocker && !NOT_DONE_STATES.has(m.state));
		if (!settled) continue;
		const lead = list.find((m) => m.role === 'manager' && !m.projectId);
		const devs = list.filter((m) => m !== lead);
		if (lead && devs.length && at(lead) < Math.max(...devs.map(at))) continue;
		for (const m of list) m.missionDone = true;
	}
}

/** The persisted half of a member: who it is, where, in which mission. */
function memberFields({ member: m, folder, projectName }) {
	return {
		id: m.id,
		role: m.role,
		missionId: m.missionId,
		projectId: m.projectId,
		projectName,
		folder,
		branch: m.branch,
		worktreePath: m.worktreePath,
	};
}

const clip = (s, n) => {
	const t = String(s ?? '').trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function countStates(societies) {
	const c = {
		total: 0, working: 0, blocked: 0, idle: 0,
		done: 0, thinking: 0, preparing: 0, orphan: 0,
	};
	for (const s of societies)
		for (const m of s.managers) {
			for (const a of [m, ...m.subagents]) {
				c.total++;
				if (a.state in c) c[a.state]++;
			}
		}
	return c;
}

/** Cheap change detection: the payload carries no volume, so this is fine. */
export function worldFingerprint(world) {
	return JSON.stringify(world, (k, v) => (k === 'now' || k === 'ageMs' ? undefined : v));
}
