/**
 * The daemon owns the fleet. The browser page is only a window onto it —
 * closing the window stops nothing (RFC §3.1, §3.12).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDb, HOME } from '../store/db.mjs';
import { createServer, buildStamp } from './http.mjs';
import { buildWorld, worldFingerprint } from '../model/world.mjs';
import {
	addProject,
	removeProject,
	moveProject,
	createSociety,
	renameSociety,
	removeSociety,
} from '../model/societies.mjs';
import {
	hireManager,
	hireDev,
	dismissMember,
	memberChanges,
	memberTree,
	memberFileDiff,
	memberCommits,
	memberReadFile,
	memberWriteFile,
	memberSummary,
	roleArgs,
	resolveProject,
	missionProjectsDetailed,
	syncLocalConfig,
	pasteInto,
	TITLE_MAX,
} from '../model/missions.mjs';
import { createRelay } from '../model/relay.mjs';
import { resolveShortRoot, checkPathBudget } from '../git/roots.mjs';
import { createReaper, fetchBranches, listBranches, removeWorktree } from '../git/worktree.mjs';
import { createPtyPool } from '../claude/pty.mjs';
import { createPool, stopManager, wakeManager } from '../model/hiring.mjs';
import { proposeBranch } from '../model/branch-name.mjs';
import { archiveMission, refreshPrs, relaunchBrief, removeHistory } from '../model/history.mjs';
import { createPreviews } from '../model/preview.mjs';
import { findEditor, findEditors, openFolder } from '../model/open.mjs';
import { pickFolder } from '../model/pick.mjs';
import { createTickets } from '../model/tickets.mjs';
import { createAttachments } from '../model/attachments.mjs';
import { isShellId, resolveShell, shellId } from '../model/shell.mjs';
import { environmentReport, sanitizedEnv } from '../claude/session.mjs';
import {
	listTemplates,
	getTemplate,
	saveTemplate,
	removeTemplate,
	discoverIn,
	importFrom,
	installInto,
	listInWorktree,
	removeFromWorktree,
} from '../model/agents.mjs';
/*
 * Aliased rather than star-imported: skills mirror the subagent API name for
 * name, so the two sets of verbs would shadow each other silently. Reading
 * `installSkills` at the call site is the whole point.
 */
import {
	listSkills,
	getSkill,
	saveSkill,
	removeSkill,
	discoverIn as discoverSkillsIn,
	importFrom as importSkillsFrom,
	discoverUser as discoverUserSkills,
	importFromUser as importUserSkills,
	installInto as installSkills,
	listInWorktree as listSkillsInWorktree,
	removeFromWorktree as removeSkillFromWorktree,
} from '../model/skills.mjs';

import { seedBuiltins } from '../model/builtins.mjs';
import { deliveryStatus, proposeCommit, commitProject, proposePr, createPr } from '../model/delivery.mjs';

export const DEFAULT_PORT = 7787;
/** The diff slice a browser asked for; anything unknown means everything. */
function diffRange(r) {
	if (r === 'committed' || r === 'uncommitted') return r;
	if (typeof r === 'string' && /^commit:[0-9a-f]{7,40}$/i.test(r)) return r;
	return 'all';
}

const PID_FILE = path.join(HOME, 'daemon.pid');
const TICK_MS = 1_000;
/** Procedures go into every agent's system prompt: refused past this, never cut. */
const RULES_MAX = 100_000;
/** The throwaway branch of a warm spare (see `createPool`): `village/spare-workspace-1a2b3c`. */
const SPARE_BRANCH = /^village\/spare-workspace-[0-9a-f]{6}$/;

function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e?.code === 'EPERM';
	}
}

/** Reads the lock, clearing it if the recorded process is gone. */
export function readLock() {
	try {
		const raw = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
		if (raw?.pid && isAlive(raw.pid)) return raw;
		fs.rmSync(PID_FILE, { force: true });
	} catch {
		/* no lock, or unreadable — treat as absent */
	}
	return null;
}

export async function start({ port = DEFAULT_PORT, sinceMs } = {}) {
	const existing = readLock();
	if (existing) {
		throw new Error(`un daemon tourne déjà (pid ${existing.pid}, port ${existing.port})`);
	}

	fs.mkdirSync(HOME, { recursive: true });

	// Refuse to start rather than fail later at deletion time. The MAX_PATH
	// failure is silent and late: everything works until a workspace has to be
	// removed, and then it simply cannot be.
	const root = resolveShortRoot();
	const budget = checkPathBudget(root);
	if (!budget.ok) throw new Error(budget.message);

	const db = openDb();
	// The village's own procedures, put in the library once (builtins.mjs).
	seedBuiltins(db);

	/** sessionId → blocker label observed on the terminal stream. */
	const ptyBlocks = new Map();

	const sessionOf = (managerId) => db.managers().find((m) => m.id === managerId)?.sessionId ?? null;

	const ptys = createPtyPool({
		log: (m) => process.stdout.write(`${m}\n`),
		onData: (id, chunk) => http.broadcast('pty', { managerId: id, chunk }),
		onBlock: (id, label) => {
			const sid = sessionOf(id);
			// Keyed by session, because that is what the world projection reads.
			if (sid) ptyBlocks.set(sid, label);
		},
		onUnblock: (id) => {
			const sid = sessionOf(id);
			if (sid) ptyBlocks.delete(sid);
		},
		onExit: (id) => {
			// A shell closing is a shell closing. Only an agent's session ending
			// says anything about the manager's state.
			if (isShellId(id)) return;
			const sid = sessionOf(id);
			if (sid) ptyBlocks.delete(sid);
			db.updateManager(id, { state: 'idle', pid: null, endedAt: Date.now() });
		},
	});

	const reaper = createReaper({ root, log: (m) => process.stdout.write(`${m}\n`) });
	reaper.sweep();
	const pool = createPool({ root, log: (m) => process.stdout.write(`${m}\n`) });

	/*
	 * Devs report to their manager (rfc-societes-multi-projets §3.3). Delivery
	 * also checks the terminal itself: a permission prompt seen on the PTY is
	 * the one moment typed text would do harm.
	 */
	const relay = createRelay({
		deliver: (managerId, text) => pasteInto(ptys, managerId, text),
		canDeliver: (managerId) => ptys.has(managerId) && !ptys.isBlocked(managerId),
		log: (m) => process.stdout.write(`${m}\n`),
	});

	const livePtys = () => new Set(ptys.ids());
	let world = buildWorld({ db, sinceMs, ptyBlocks, livePtys: livePtys() });
	let fingerprint = worldFingerprint(world);
	/** blocker hash → true, so an alert fires once per blocker, not per tick. */
	const alerted = new Map();

	/*
	 * Previews are pushed, not polled: a dev server announces its URL whenever
	 * it feels like it — three seconds in, or thirty — and a page that had to
	 * ask would either poll for nothing or show a spinner past the answer.
	 */
	const previews = createPreviews({
		log: (m) => process.stdout.write(`${m}\n`),
		onChange: (p) => http.broadcast('preview', p),
	});

	// The user's tickets, from Azure DevOps or Jira: fetched only when asked.
	const tickets = createTickets();

	// Files attached to a mission, staged until it is launched; a day-old one
	// that never was is swept.
	const stash = createAttachments();
	stash.sweep();
	setInterval(() => stash.sweep(), 3600_000).unref();

	const http = createServer({
		port,
		getWorld: () => world,
		getBacklog: () => backlog(world),
		onMessage: (msg) =>
			handleMessage(msg, {
				db, root, ptys, pool, reaper, previews, port, relay, tickets, stash,
				getWorld: () => world,
				onStopRequest: () => shutdown().finally(() => process.exit(0)),
			}),
		onUpload: (name, buffer) => stash.stage(name, buffer),
	});

	await http.listen();
	fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }));

	/*
	 * Tell open pages when the frontend has been rebuilt.
	 *
	 * `npm start` watches and rebuilds, but nothing reloads the tab, so every
	 * change silently kept running the old bundle — a fixed bug looks exactly
	 * like an unfixed one. The daemon already polls once a second; noticing a
	 * new build costs one stat of a handful of files.
	 */
	let stamp = buildStamp();

	const tick = setInterval(() => {
		try {
			const nextStamp = buildStamp();
			if (stamp && nextStamp && nextStamp !== stamp) {
				stamp = nextStamp;
				http.broadcast('reload', { at: nextStamp });
			}

			const next = buildWorld({ db, sinceMs, ptyBlocks, livePtys: livePtys() });
			const fp = worldFingerprint(next);
			world = next;
			if (fp !== fingerprint) {
				fingerprint = fp;
				http.broadcast('world', next);
			}
			fireAlerts(next, alerted, http);
			relay.observe(next);
		} catch (e) {
			// A tick must never kill the daemon: the village degrades, it does
			// not disappear.
			process.stderr.write(`tick error: ${e?.stack ?? e}\n`);
		}
	}, TICK_MS);
	tick.unref?.();

	const url = `http://127.0.0.1:${port}/`;
	// Workspaces created before local config was copied, or whose main
	// checkout gained a file since: brought up to date once, at startup.
	for (const mission of db.missions()) {
		const copied = syncLocalConfig(db, mission);
		if (copied.length) process.stdout.write(`config locale copiée : ${copied.join(', ')}\n`);
	}
	// Adopt what a previous run already prepared before building anything new:
	// the pool is in-memory, and without this every restart silently paid for
	// another full dependency install.
	void pool
		.adopt(db.projects(), {
			managers: db.managers(),
			onSurplus: async (project, spare) => {
				const removed = await removeWorktree({
					repoPath: project.repoPath,
					worktreePath: spare.worktreePath,
					force: true,
					root,
				});
				if (removed.queuedForDeletion) reaper.enqueue(removed.queuedForDeletion);
			},
		})
		.then(() => pool.replenish(db.projects()))
		.catch(() => pool.replenish(db.projects()));

	if (db.migration?.migrated) {
		process.stdout.write(
			`base migrée : ${db.migration.projects} projet(s) rangé(s) dans une société par défaut, ` +
				`${db.migration.missions} manager(s) conservé(s)\n`,
		);
	}

	// The transcript failure is silent, so say something while it is still
	// cheap to act on.
	const envReport = environmentReport();
	if (envReport.contaminated) {
		process.stdout.write(
			`environnement assaini : ${envReport.droppedEnvVars} variables CLAUDE_CODE_* retirées ` +
				`(sinon les sessions n'écriraient aucun transcript)\n`,
		);
	}
	if (envReport.binResolved === false) {
		process.stdout.write(`attention : claude introuvable à ${envReport.bin}\n`);
	}

	const shutdown = async () => {
		clearInterval(tick);
		ptys.killAll();
		// A dev server the daemon started has no reason to outlive it, and an
		// orphan holding a port is exactly what makes the next run mysterious.
		previews.killAll();
		await http.close();
		try {
			db.close();
		} catch {
			/* ignore */
		}
		fs.rmSync(PID_FILE, { force: true });
	};

	for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
		process.on(sig, () => {
			shutdown().finally(() => process.exit(0));
		});
	}

	return {
		url, port, db, http, root, ptys, pool, reaper, previews, relay, shutdown,
		getWorld: () => world,
		ptyBlocks,
	};
}

/**
 * Blockers waiting right now.
 *
 * With no page open no notification can be shown, so the daemon simply keeps
 * the state and a freshly attached page is told what it missed. Otherwise
 * closing the window for an afternoon means silently losing every alert.
 */
function backlog(world) {
	const waiting = [];
	for (const s of world.societies)
		for (const m of s.managers)
			for (const a of [m, ...m.subagents])
				if (a.blocker) waiting.push({ society: s.name, agent: a.name ?? a.title ?? a.id, blocker: a.blocker });
	return waiting;
}

/**
 * Emit one alert per distinct blocker.
 *
 * Without this an agent blocked for ten minutes would emit six hundred
 * notifications (RFC §3.11).
 */
function fireAlerts(world, alerted, http) {
	const live = new Set();
	for (const s of world.societies)
		for (const m of s.managers)
			for (const a of [m, ...m.subagents]) {
				if (!a.blocker) continue;
				live.add(a.blocker.hash);
				if (alerted.has(a.blocker.hash)) continue;
				alerted.set(a.blocker.hash, Date.now());
				http.broadcast('alert', {
					society: s.name,
					agent: a.name ?? a.title ?? a.sessionId,
					blocker: a.blocker,
				});
			}
	// Forget resolved blockers, so the same question can alert again later.
	for (const h of [...alerted.keys()]) if (!live.has(h)) alerted.delete(h);
}

async function handleMessage(msg, { db, root, ptys, pool, reaper, previews, port, relay, tickets, stash, getWorld, onStopRequest }) {
	const societyOf = (id) => db.society(id);
	const projectOf = (id) => db.project(id);
	const log = (m) => process.stdout.write(`${m}\n`);

	/**
	 * Which directory a message is about, and what to call it.
	 *
	 * A manager means ITS OWN worktree — that is the point of the isolation:
	 * previewing or editing what this agent built, not what the repository
	 * looked like before it started. A society means the repository itself.
	 *
	 * The path is looked up here, never sent by the page: a client that could
	 * name a directory could make the daemon run a dev server in it, or open it.
	 */
	const targetOf = () => {
		if (msg?.managerId) {
			const m = db.manager(msg.managerId);
			if (!m) return { ok: false, error: 'manager inconnu' };
			// The repository too: its git-ignored local config is copied into the
			// worktree before a preview starts.
			const repoPath = m.projectId ? projectOf(m.projectId)?.repoPath ?? null : null;
			return { ok: true, id: m.id, dir: m.worktreePath, repoPath, label: m.branch ?? m.mission ?? m.id };
		}
		if (msg?.projectId) {
			const p = projectOf(msg.projectId);
			if (!p) return { ok: false, error: 'projet inconnu' };
			// Prefixed so a project and a member can never collide on one key.
			return { ok: true, id: `proj:${p.id}`, dir: p.repoPath, label: p.name };
		}
		return { ok: false, error: 'aucune cible' };
	};

	/** A member, or a readable refusal. */
	const worktreeOf = (managerId) => {
		const m = db.manager(managerId);
		if (!m) return { ok: false, error: 'manager inconnu' };
		return { ok: true, m };
	};

	/** The mission an MCP call is about — fixed by the server's environment. */
	const missionOf = () => {
		const mission = msg?.missionId ? db.mission(msg.missionId) : null;
		return mission ? { ok: true, mission } : { ok: false, error: 'mission inconnue' };
	};

	/** Stop what holds files in a member's directory before it goes. */
	const release = (id) => {
		previews.stop(id);
		ptys.kill(shellId(id));
	};

	/** The git-ignored local config of a mission's projects, into its worktrees. */
	const syncMissionOf = (missionId) => {
		if (!missionId) return;
		const copied = syncLocalConfig(db, db.mission(String(missionId)));
		if (copied.length) log(`config locale copiée : ${copied.join(', ')}`);
	};

	/** A member's role options, given again on every resume. */
	const wakeArgs = (managerId) => {
		const m = db.manager(managerId);
		return m ? roleArgs(db, m, { port }) : [];
	};

	/** A repository to discover templates in: a project's, by id. */
	const repoOf = (m) => projectOf(m?.projectId)?.repoPath ?? null;

	/** The live, transcript-derived view of a society — states, last answers. */
	const getWorldSociety = (id) => getWorld?.()?.societies.find((s) => s.id === id) ?? null;

	/** The dev of a project in a mission, if one is hired. */
	const devOf = (missionId, projectId) =>
		db.membersOf(missionId).find((m) => m.role === 'dev' && m.projectId === projectId) ?? null;
	try {
		switch (msg?.type) {
			case 'ping':
				return { ok: true, pong: Date.now() };
			case 'daemon:stop':
				// Asked over the API so that shutdown() runs inside the daemon: a
				// signal would terminate it on Windows without running any handler,
				// leaving the database and the server closed by nobody.
				setTimeout(() => {
					void onStopRequest?.();
				}, 50).unref();
				return { ok: true, stopping: true };
			case 'society:list':
				return { ok: true, societies: db.societies(), projects: db.projects() };
			case 'society:create':
				return createSociety(db, msg.name);
			case 'society:rename':
				return renameSociety(db, msg.id, msg.name);
			case 'society:remove':
				return removeSociety(db, msg.id);
			case 'society:pick':
			case 'project:pick':
				return pickFolder();

			case 'project:add':
			// Kept for pages still on the previous bundle: adding "a society" by
			// path is adding a project to the default one.
			case 'society:add': {
				const r = await addProject(db, msg.target, { root, societyId: msg.societyId });
				// Start warming a workspace straight away, so the first hire on a
				// freshly added project is instant rather than 37 seconds.
				if (r.ok) pool?.replenish([projectOf(r.id)].filter(Boolean));
				return r;
			}
			case 'project:remove':
				return removeProject(db, msg.id);
			case 'project:move':
				return moveProject(db, msg.id, msg.societyId);
			case 'project:setAgents': {
				if (!projectOf(msg.projectId)) return { ok: false, error: 'projet inconnu' };
				db.setProjectAgents(msg.projectId, msg.names ?? []);
				return { ok: true, names: db.projectAgents(msg.projectId) };
			}
			case 'project:setSkills': {
				if (!projectOf(msg.projectId)) return { ok: false, error: 'projet inconnu' };
				db.setProjectSkills(msg.projectId, msg.names ?? []);
				return { ok: true, names: db.projectSkills(msg.projectId) };
			}
			case 'society:setRules': {
				if (!societyOf(msg.societyId)) return { ok: false, error: 'société inconnue' };
				if (String(msg.rules ?? '').length > RULES_MAX) return { ok: false, error: 'procédures trop longues (100 000 caractères max)' };
				db.setSocietyRules(msg.societyId, String(msg.rules ?? ''));
				if (Array.isArray(msg.procedures)) db.setSocietyProcedures(msg.societyId, msg.procedures.map(String));
				return { ok: true, rules: db.society(msg.societyId).rules };
			}
			case 'project:setRules': {
				if (!projectOf(msg.projectId)) return { ok: false, error: 'projet inconnu' };
				if (String(msg.rules ?? '').length > RULES_MAX) return { ok: false, error: 'procédures trop longues (100 000 caractères max)' };
				db.setProjectRules(msg.projectId, String(msg.rules ?? ''));
				if (Array.isArray(msg.procedures)) db.setProjectProcedures(msg.projectId, msg.procedures.map(String));
				return { ok: true, rules: db.project(msg.projectId).rules };
			}

			// ------------------------------------------------------- procedures
			case 'procedure:list':
				return { ok: true, procedures: db.procedures().map((p) => ({ ...p, usedBy: db.procedureUsers(p.id) })) };
			case 'procedure:save': {
				const p = msg.procedure ?? {};
				const name = String(p.name ?? '').replace(/\s+/g, ' ').trim();
				if (!name) return { ok: false, error: 'donne un nom à la procédure' };
				if (name.length > 80) return { ok: false, error: 'nom trop long (80 caractères max)' };
				if (String(p.description ?? '').length > 500) return { ok: false, error: 'description trop longue (500 caractères max)' };
				if (String(p.body ?? '').length > RULES_MAX) return { ok: false, error: 'procédure trop longue (100 000 caractères max)' };
				if (!String(p.body ?? '').trim()) return { ok: false, error: 'écris au moins une règle' };
				if (p.id && !db.procedure(String(p.id))) return { ok: false, error: 'procédure introuvable' };
				const clash = db.procedures().find((x) => x.name.toLowerCase() === name.toLowerCase() && x.id !== p.id);
				if (clash) return { ok: false, error: 'une procédure porte déjà ce nom' };
				const id = db.saveProcedure({
					id: p.id ? String(p.id) : undefined,
					name,
					description: String(p.description ?? '').trim(),
					body: String(p.body ?? '').replace(/\r\n/g, '\n'),
				});
				return { ok: true, procedure: db.procedure(id) };
			}
			case 'procedure:remove': {
				if (!db.procedure(String(msg.id ?? ''))) return { ok: false, error: 'procédure introuvable' };
				db.removeProcedure(String(msg.id));
				return { ok: true };
			}
			case 'society:setAgents': {
				if (!societyOf(msg.societyId)) return { ok: false, error: 'société inconnue' };
				db.setSocietyAgents(msg.societyId, msg.names ?? []);
				return { ok: true, names: db.societyAgents(msg.societyId) };
			}
			case 'society:setSkills': {
				if (!societyOf(msg.societyId)) return { ok: false, error: 'société inconnue' };
				db.setSocietySkills(msg.societyId, msg.names ?? []);
				return { ok: true, names: db.societySkills(msg.societyId) };
			}

			case 'manager:hire':
				return await hireManager({
					db,
					pool,
					ptys,
					society: societyOf(msg.societyId),
					projectIds: msg.projectIds,
					mission: msg.mission,
					title: msg.title,
					branch: msg.branch,
					attachments: msg.attachments,
					stash,
					agents: msg.agents,
					skills: msg.skills,
					root,
					port,
					log,
				});

			// ---------------------------------------------- finished missions
			case 'history:list': {
				if (!societyOf(msg.societyId)) return { ok: false, error: 'société inconnue' };
				return { ok: true, history: db.historyOf(msg.societyId) };
			}
			case 'history:refresh':
				return await refreshPrs(db, String(msg.id ?? ''));
			case 'history:remove':
				return removeHistory(db, String(msg.id ?? ''));
			/*
			 * What the mission form is filled with to pick a finished mission up:
			 * the same branch and projects, and a brief that says what was done.
			 * Nothing is created here — the user reads it and launches.
			 */
			case 'history:relaunch': {
				const entry = db.historyEntry(String(msg.id ?? ''));
				if (!entry) return { ok: false, error: 'mission introuvable dans l’historique' };
				const projectIds = entry.projects.map((p) => p.projectId).filter((id) => db.project(id));
				return { ok: true, title: entry.title, text: relaunchBrief(entry), branch: entry.branch, projectIds };
			}

			// The new branch's name, by the procedures: proposed, then edited in the form.
			case 'mission:proposeBranch':
				return await proposeBranch(db, {
					societyId: msg.societyId,
					projectIds: Array.isArray(msg.projectIds) ? msg.projectIds.map(String) : [],
					title: String(msg.title ?? ''),
					text: String(msg.text ?? ''),
					ticket: msg.ticket && typeof msg.ticket === 'object'
						? { key: String(msg.ticket.key ?? ''), title: String(msg.ticket.title ?? ''), type: String(msg.ticket.type ?? '') }
						: null,
				});
			case 'mission:rename': {
				const mission = db.mission(msg.missionId);
				if (!mission) return { ok: false, error: 'mission inconnue' };
				const title = String(msg.title ?? '').replace(/\s+/g, ' ').trim();
				if (title.length > TITLE_MAX) return { ok: false, error: `titre trop long (${TITLE_MAX} caractères max)` };
				db.setMissionTitle(mission.id, title);
				return { ok: true, title };
			}

			// ------------------------------------------ devs, from the page
			case 'dev:hire':
				return await hireDev({
					db,
					pool,
					ptys,
					missionId: msg.missionId,
					projectId: msg.projectId,
					task: msg.task,
					root,
					port,
					log,
				});

			// ------------------------- the manager's MCP tools (src/mcp)
			case 'mission:projects': {
				const mo = missionOf();
				if (!mo.ok) return mo;
				const inMission = new Map(missionProjectsDetailed(db, mo.mission).map((p) => [p.id, p]));
				const lines = db.projectsOf(mo.mission.societyId).map((p) => {
					const mp = inMission.get(p.id);
					const dev = devOf(mo.mission.id, p.id);
					return mp
						? `- ${mp.folder}/ — ${p.name} (dans la mission${dev ? ', dev embauché' : ', pas encore de dev'})`
						: `- ${p.name} — hors mission (hire_dev l’y fait entrer)`;
				});
				return { ok: true, text: `Projets de la société :\n${lines.join('\n')}` };
			}
			case 'mission:hireDev': {
				const mo = missionOf();
				if (!mo.ok) return mo;
				const project = resolveProject(db, mo.mission, msg.project);
				if (!project) return { ok: false, error: `projet introuvable : ${msg.project} (voir list_projects)` };
				const r = await hireDev({
					db, pool, ptys, missionId: mo.mission.id, projectId: project.id,
					task: msg.task, root, port, log,
				});
				if (!r.ok) return r;
				return {
					ok: true,
					text:
						`Dev de « ${project.name} » embauché dans ${r.folder}/` +
						(r.preparing ? ' (workspace en préparation, il démarrera ensuite).' : '.') +
						' Tu seras prévenu quand il aura fini ou s’il est bloqué.',
				};
			}
			case 'mission:messageDev': {
				const mo = missionOf();
				if (!mo.ok) return mo;
				const project = resolveProject(db, mo.mission, msg.project);
				if (!project) return { ok: false, error: `projet introuvable : ${msg.project}` };
				const dev = devOf(mo.mission.id, project.id);
				if (!dev) return { ok: false, error: `aucun dev sur « ${project.name} » — embauche-le avec hire_dev` };
				const text = String(msg.text ?? '').trim();
				if (!text) return { ok: false, error: 'message vide' };
				if (!pasteInto(ptys, dev.id, `[manager] ${text}`)) {
					return { ok: false, error: `la session du dev « ${project.name} » ne tourne pas (arrêtée ou en préparation)` };
				}
				return { ok: true, text: `Message envoyé au dev de « ${project.name} ».` };
			}
			case 'mission:devs': {
				const mo = missionOf();
				if (!mo.ok) return mo;
				// The database is the list — a dev hired a second ago is not in the
				// world yet; the world only adds what transcripts say about it.
				const live = new Map(
					(getWorldSociety(mo.mission.societyId)?.managers ?? []).map((m) => [m.id, m]),
				);
				const folders = new Map(db.missionProjects(mo.mission.id).map((mp) => [mp.projectId, mp.folder]));
				const devs = db
					.membersOf(mo.mission.id)
					.filter((m) => m.role === 'dev')
					.map((m) => live.get(m.id) ?? { ...m, folder: folders.get(m.projectId) ?? null });
				if (!devs.length) return { ok: true, text: 'Aucun dev embauché dans cette mission.' };
				const label = (m) =>
					m.state === 'blocked'
						? `bloqué (${m.blocker?.label ?? '?'})`
						: m.turnEnded
							? 'tour terminé'
							: m.state;
				return {
					ok: true,
					text: devs
						.map(
							(m) =>
								`- ${m.folder ?? m.projectName}/ : ${label(m)}` +
								(m.action ? ` · ${m.action}` : '') +
								(m.lastText ? `\n  dernière réponse : ${m.lastText.slice(0, 300)}` : ''),
						)
						.join('\n'),
				};
			}

			/*
			 * A manager's own subagents, changed while it is already at work.
			 *
			 * Claude Code loads `.claude/agents` at session start and does not
			 * watch it, so writing the file changes nothing until the session is
			 * restarted. `manager:reload` exists for exactly that, and the UI says
			 * so rather than letting the change look applied when it is not.
			 */
			case 'manager:agents': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return {
					ok: true,
					installed: listInWorktree(ctx.m.worktreePath),
					available: listTemplates().map((t) => ({
						name: t.name,
						description: t.description,
						model: t.model,
						color: t.color,
					})),
				};
			}
			case 'manager:agentAdd': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				const r = installInto(ctx.m.worktreePath, [msg.name]);
				if (!r.ok) return r;
				if (!r.installed.length) return { ok: false, error: 'modèle introuvable' };
				return { ok: true, installed: r.installed, needsReload: true };
			}
			case 'manager:agentRemove': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				const r = removeFromWorktree(ctx.m.worktreePath, msg.name);
				return r.ok ? { ok: true, needsReload: true } : r;
			}
			/*
			 * A manager's skills, same story as its subagents: `.claude/skills` is
			 * read once at session start, so every change here is followed by the
			 * reload banner rather than pretending to have taken effect.
			 */
			case 'manager:skills': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return {
					ok: true,
					installed: listSkillsInWorktree(ctx.m.worktreePath),
					available: listSkills().map((s) => ({
						name: s.name,
						description: s.description,
						files: s.files,
					})),
				};
			}
			case 'manager:skillAdd': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				const r = installSkills(ctx.m.worktreePath, [msg.name]);
				if (!r.ok) return r;
				if (!r.installed.length) return { ok: false, error: 'skill introuvable' };
				return { ok: true, installed: r.installed, needsReload: true };
			}
			case 'manager:skillRemove': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				const r = removeSkillFromWorktree(ctx.m.worktreePath, msg.name);
				return r.ok ? { ok: true, needsReload: true } : r;
			}
			case 'manager:reload': {
				// Stop then resume: a new process, the same conversation, and a
				// fresh read of `.claude/agents`.
				const stopped = stopManager({ db, ptys, managerId: msg.managerId });
				if (!stopped.ok) return stopped;
				return await wakeManager({ db, ptys, managerId: msg.managerId, extra: wakeArgs(msg.managerId) });
			}

			// ------------------------------------------------ subagent templates
			case 'agent:list':
				return { ok: true, agents: listTemplates() };
			case 'agent:get': {
				const t = getTemplate(msg.name);
				return t ? { ok: true, agent: t } : { ok: false, error: 'modèle introuvable' };
			}
			case 'agent:save':
				return saveTemplate(msg.agent ?? {});
			case 'agent:remove':
				return removeTemplate(msg.name);
			case 'agent:discover': {
				// What a repository already carries, so good agents can be adopted
				// rather than retyped.
				const repo = repoOf(msg);
				if (!repo) return { ok: false, error: 'projet inconnu' };
				return { ok: true, agents: discoverIn(repo) };
			}
			case 'agent:import': {
				const repo = repoOf(msg);
				if (!repo) return { ok: false, error: 'projet inconnu' };
				return importFrom(repo, msg.names);
			}

			// ---------------------------------------------------------- skills
			case 'skill:list':
				return { ok: true, skills: listSkills() };
			case 'skill:get': {
				const s = getSkill(msg.name);
				return s ? { ok: true, skill: s } : { ok: false, error: 'skill introuvable' };
			}
			case 'skill:save':
				return saveSkill(msg.skill ?? {});
			case 'skill:remove':
				return removeSkill(msg.name);
			case 'skill:discover': {
				// The user's own skills: the daemon knows where they live, the page
				// only says "mine" — it never names a path.
				if (msg.source === 'user') return { ok: true, skills: discoverUserSkills() };
				const repo = repoOf(msg);
				if (!repo) return { ok: false, error: 'projet inconnu' };
				return { ok: true, skills: discoverSkillsIn(repo) };
			}
			case 'skill:import': {
				if (msg.source === 'user') return importUserSkills(msg.names);
				const repo = repoOf(msg);
				if (!repo) return { ok: false, error: 'projet inconnu' };
				return importSkillsFrom(repo, msg.names);
			}
			// --------------------------------------------------------- aperçu
			case 'preview:start': {
				const t = targetOf();
				if (!t.ok) return t;
				return await previews.start(t);
			}
			case 'preview:stop': {
				const t = targetOf();
				if (!t.ok) return t;
				return previews.stop(t.id);
			}
			case 'preview:status': {
				const t = targetOf();
				if (!t.ok) return t;
				return { ok: true, preview: previews.status(t.id) };
			}
			case 'preview:list':
				return { ok: true, previews: previews.all() };

			// --------------------------------------------- ouvrir à la main
			/*
			 * A worktree is an ordinary directory with an ordinary checkout in it,
			 * so editing it yourself needs no special mode — only a way to find it.
			 * The path was in the database and nowhere on screen.
			 */
			case 'open:path': {
				// A whole mission: its directory, every project of it on its branch.
				let t;
				if (msg?.missionId && !msg.managerId && !msg.projectId) {
					const mission = db.mission(String(msg.missionId));
					if (!mission) return { ok: false, error: 'mission inconnue' };
					// A legacy mission has no directory of its own: its one member's worktree.
					const dir = mission.legacy ? db.membersOf(mission.id)[0]?.worktreePath ?? null : mission.dir;
					t = { ok: true, dir, label: mission.branch ?? mission.id };
				} else {
					t = targetOf();
				}
				if (!t.ok) return t;
				// Opened by hand: it must run as the main checkout does.
				syncMissionOf(msg.missionId ?? db.manager(msg.managerId ?? '')?.missionId);
				const mode = ['editor', 'vscode', 'rider'].includes(msg.mode) ? msg.mode : 'files';
				const r = openFolder(t.dir, { mode });
				return r.ok ? { ...r, label: t.label } : r;
			}
			case 'open:tools':
				return { ok: true, editor: findEditor(), editors: findEditors(), platform: process.platform };

			/*
			 * A real shell, in the manager's worktree.
			 *
			 * The terminal beside it is the agent's session: typing `git push`
			 * there sends a message to Claude, not a command to a shell. An agent
			 * that ends with "now run this" had nowhere in the app to be obeyed.
			 */
			case 'shell:open': {
				const m = db.manager(msg.managerId);
				if (!m) return { ok: false, error: 'manager inconnu' };
				if (!fs.existsSync(m.worktreePath)) {
					return { ok: false, error: 'workspace disparu' };
				}
				const id = shellId(m.id);
				// Idempotent: reopening the tab attaches to the shell you left,
				// with its history and its current directory.
				if (ptys.has(id)) return { ok: true, id, already: true };

				syncMissionOf(m.missionId);
				const { bin, args } = resolveShell();
				// The same sanitised environment as a session: a `claude` launched
				// from this shell must write its transcript like any other.
				const { env } = sanitizedEnv();
				const spawned = ptys.spawn(id, { bin, args, cwd: m.worktreePath, env });
				if (!spawned.ok) return spawned;
				return { ok: true, id, bin, cwd: m.worktreePath };
			}
			case 'shell:close':
				return { ok: ptys.kill(shellId(msg.managerId)) };

			case 'manager:stop':
				return stopManager({ db, ptys, managerId: msg.managerId });
			case 'manager:wake': {
				syncMissionOf(db.manager(msg.managerId ?? '')?.missionId);
				return await wakeManager({ db, ptys, managerId: msg.managerId, extra: wakeArgs(msg.managerId) });
			}
			/*
			 * What a member changed. A dev answers for its project; a coordinating
			 * manager for the whole mission, every path prefixed by its folder.
			 */
			case 'manager:summary': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return { ...(await memberSummary(db, ctx.m)), branch: ctx.m.branch };
			}
			case 'manager:tree': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return { ...(await memberTree(db, ctx.m, { range: diffRange(msg.range) })), branch: ctx.m.branch };
			}
			case 'manager:changes': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return { ...(await memberChanges(db, ctx.m, { range: diffRange(msg.range) })), branch: ctx.m.branch };
			}
			case 'manager:commits': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return await memberCommits(db, ctx.m);
			}
			case 'manager:fileDiff': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return await memberFileDiff(db, ctx.m, msg.path, { full: Boolean(msg.full), range: diffRange(msg.range) });
			}
			// Edited by hand in the diff explorer: read, then saved unless it moved.
			case 'manager:readFile': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return memberReadFile(db, ctx.m, msg.path);
			}
			case 'manager:writeFile': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return memberWriteFile(db, ctx.m, msg.path, msg.content, String(msg.hash ?? ''));
			}

			/*
			 * Delivery (model/delivery.mjs): Claude proposes, the user validates,
			 * and only then does anything get committed, pushed or opened.
			 */
			case 'delivery:status': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return await deliveryStatus(db, ctx.m);
			}
			case 'delivery:proposeCommit': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return await proposeCommit(db, ctx.m);
			}
			case 'delivery:commit': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				const r = await commitProject(db, ctx.m, { key: msg.key, title: msg.title, body: msg.body });
				if (r.ok) log(`commit ${r.sha} : ${String(msg.title ?? '').slice(0, 60)}`);
				return r;
			}
			case 'delivery:proposePr': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				return await proposePr(db, ctx.m, { key: msg.key });
			}
			case 'delivery:createPr': {
				const ctx = worktreeOf(msg.managerId);
				if (!ctx.ok) return ctx;
				const r = await createPr(db, ctx.m, { key: msg.key, title: msg.title, body: msg.body });
				if (r.ok) log(`PR ${r.updated ? 'mise à jour' : 'créée'} : ${r.url}`);
				return r;
			}

			case 'manager:dismiss':
				/*
				 * The preview dies first, and this is not politeness.
				 * Dismissing deletes the worktree, and on Windows a directory
				 * cannot be removed while a process holds files inside it — a dev
				 * server watching `node_modules` would turn the removal into a
				 * mystery permission error long after anyone connected the two.
				 * A shell sitting in that directory holds it just as firmly.
				 */
				{
					const r = await dismissMember({
						db,
						ptys,
						reaper,
						managerId: msg.managerId,
						// Off unless asked: the devs keep working by default (§3.4).
						withDevs: Boolean(msg.withDevs),
						force: Boolean(msg.force),
						root,
						onLeave: release,
						onClose: async (mission) => {
							const e = await archiveMission(db, mission);
							if (e) log(`mission archivée : ${e.title} (${e.prs.length} PR)`);
						},
					});
					if (r.ok) for (const id of r.removed) relay?.forget(id);
					return r;
				}

			// --------------------------------------------------------- tickets
			case 'branches:list': {
				/*
				 * The branches a mission could start on, across the projects it
				 * will span. One name per row, with the projects that have it:
				 * the mission puts every project on that one name, and creates it
				 * from the base where a project does not have it yet.
				 */
				const ids = [...new Set((msg.projectIds ?? []).map(String))];
				const projects = ids.map((id) => projectOf(id)).filter(Boolean);
				if (!projects.length) return { ok: false, error: 'choisis au moins un projet' };
				const errors = [];
				if (msg.fetch) {
					const fetched = await Promise.all(projects.map((p) => fetchBranches(p.repoPath)));
					fetched.forEach((r, i) => !r.ok && errors.push(`${projects[i].name} : ${r.error}`));
				}
				const lists = await Promise.all(projects.map((p) => listBranches(p.repoPath)));
				const byName = new Map();
				lists.forEach((r, i) => {
					if (!r.ok) return errors.push(`${projects[i].name} : ${r.error}`);
					const p = projects[i];
					for (const b of r.branches) {
						// The base branch is where missions start, not one to take over;
						// a pool spare's branch is a placeholder nobody chose.
						if (b.name === p.defaultBranch || SPARE_BRANCH.test(b.name)) continue;
						const row = byName.get(b.name) ?? { name: b.name, date: 0, subject: '', projects: [], inUse: [] };
						row.projects.push({ id: p.id, name: p.name, local: b.local, remote: b.remote });
						if (b.inUse) row.inUse.push({ project: p.name, path: b.inUse });
						if (b.date > row.date) {
							row.date = b.date;
							row.subject = b.subject;
						}
						byName.set(b.name, row);
					}
				});
				const branches = [...byName.values()].sort((a, b) => b.date - a.date).slice(0, 500);
				return { ok: true, branches, errors };
			}

			case 'attachment:discard':
				return stash?.discard(msg.id) ?? { ok: false, error: 'pièces jointes indisponibles' };

			case 'tickets:status':
				return tickets?.status() ?? { ok: false, error: 'tickets indisponibles' };
			case 'tickets:connect':
				return (await tickets?.connect(msg)) ?? { ok: false, error: 'tickets indisponibles' };
			case 'tickets:disconnect':
				return tickets?.disconnect() ?? { ok: false, error: 'tickets indisponibles' };
			case 'tickets:detail':
				return (await tickets?.detail(msg.ref)) ?? { ok: false, error: 'tickets indisponibles' };
			case 'tickets:list':
				return (await tickets?.list()) ?? { ok: false, error: 'tickets indisponibles' };

			case 'pty:input':
				return { ok: ptys.write(msg.managerId, msg.data) };
			case 'pty:resize':
				return { ok: ptys.resize(msg.managerId, msg.cols, msg.rows) };
			case 'pty:attach':
				return { ok: true, buffer: ptys.buffer(msg.managerId), live: ptys.has(msg.managerId) };

			default:
				return { ok: false, error: `message inconnu : ${msg?.type ?? '(aucun)'}` };
		}
	} catch (e) {
		// A handler that throws must surface as a readable error, not as a 500
		// with a stack trace in the browser console.
		return { ok: false, error: String(e?.message ?? e) };
	}
}

export function status() {
	const lock = readLock();
	return lock ? { running: true, ...lock } : { running: false };
}

/**
 * Stop the daemon, and everything it spawned.
 *
 * On Windows SIGTERM is not a real signal: `process.kill(pid, 'SIGTERM')`
 * terminates the process outright without ever running its JS handler —
 * measured, a child that registers one exits code 1 having printed nothing.
 * So the previous path never executed shutdown(): the database was never
 * closed, the HTTP server never closed, ptys.killAll() never called.
 *
 * What it did NOT do is leak sessions. The claim that a claude.exe outlived
 * `stop` does not reproduce: three faithful runs of the old path, each with a
 * PTY child and a grandchild of its own, left zero survivors, and so did a run
 * driving the real claude.exe. Windows tears ConPTY children down with the
 * pseudoconsole when its owner dies. (`pty.mjs` records the same correction
 * for the same misattributed observation.)
 *
 * So this is not a fix for an orphan leak. It is the difference between
 * cleanup that happens on purpose and cleanup that happens by accident:
 * asking over the API is the only way those three closes run at all. The tree
 * kill below stays for the daemon that cannot be reached or will not go.
 */
export async function stop({ timeoutMs = 8000 } = {}) {
	const lock = readLock();
	if (!lock) return { stopped: false, reason: 'aucun daemon en cours' };

	// Ask the daemon to stop itself. This is not politeness: it is the only way
	// shutdown() runs at all, and with it the PTY kill, the server close and the
	// database close.
	let asked = false;
	try {
		const res = await fetch(`http://127.0.0.1:${lock.port}/api/send`, {
			method: 'POST',
			// A write, so Origin is required — and this caller is not a browser,
			// which is exactly the gap the removed token used to cover.
			headers: {
				'content-type': 'application/json',
				origin: `http://127.0.0.1:${lock.port}`,
			},
			body: JSON.stringify({ type: 'daemon:stop' }),
			signal: AbortSignal.timeout(3000),
		});
		asked = res.ok;
	} catch {
		/* unreachable daemon: fall through to the blunt path */
	}

	const deadline = Date.now() + timeoutMs;
	while (asked && Date.now() < deadline && isAlive(lock.pid)) {
		await new Promise((r) => setTimeout(r, 150));
	}

	if (isAlive(lock.pid)) {
		// It did not go quietly. Sessions may leak, but the daemon must not.
		try {
			if (process.platform === 'win32') {
				execFileSync('taskkill', ['/F', '/T', '/PID', String(lock.pid)], {
					windowsHide: true, stdio: 'ignore',
				});
			} else {
				process.kill(lock.pid, 'SIGKILL');
			}
		} catch {
			/* already gone */
		}
	}

	fs.rmSync(PID_FILE, { force: true });
	return { stopped: true, pid: lock.pid, graceful: asked };
}
