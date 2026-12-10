/**
 * Missions — a manager coordinating one dev per project
 * (rfc-societes-multi-projets §3).
 *
 *   <root>/m/<mission8>/
 *   ├── CLAUDE.md          the mission and its projects, neutral for every role
 *   ├── .village-mcp.json  the manager's tools (hire_dev, message_dev, …)
 *   ├── front/             worktree of project "front", branch <mission branch>
 *   └── back/              worktree of project "back",  same branch name
 *
 * The manager runs at the root and coordinates; each dev runs in its project's
 * folder and codes. Roles are given by `--append-system-prompt`, never by the
 * CLAUDE.md: Claude Code reads CLAUDE.md files UP the tree, so a dev in
 * `front/` reads the mission's too — anything role-specific written there
 * would tell every dev it is the manager.
 *
 * A legacy mission (migrated from the one-repository model) has one project,
 * its directory IS that project's worktree, and its manager codes as before.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../git/repo.mjs';
import { missionsRoot, gcRoot } from '../git/roots.mjs';
import {
	branchNameFor,
	checkoutWorktree,
	findBranch,
	isValidBranchName,
	listBranches,
	switchWorktree,
	createWorktree,
	moveWorktree,
	removeWorktree,
	isDirty,
	isMerged,
	summarise,
	changedFiles,
	projectTree,
	branchCommits,
	fileDiff,
	readWorkFile,
	writeWorkFile,
} from '../git/worktree.mjs';
import { newSessionId, buildArgs, resolveClaudeBin, sanitizedEnv } from '../claude/session.mjs';
import { runInstall } from './hiring.mjs';
import { copyLocalConfig } from './preview.mjs';
import { installInto } from './agents.mjs';
import { installInto as installSkills } from './skills.mjs';
import { ATTACHMENTS_FOLDER, ATTACHMENTS_PER_MISSION, attachmentsBlock } from './attachments.mjs';
import { DRILL_SKILL, autoBlock, autoProcedures, isTicketMission } from './builtins.mjs';
import { listSkills } from './skills.mjs';

const newId = () => crypto.randomBytes(6).toString('hex');
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The stdio MCP server the manager is started with (§4). */
export const MCP_SERVER = path.resolve(HERE, '..', 'mcp', 'village-mcp.mjs');
/** The tool prefix Claude Code gives that server's tools; allowed up front. */
export const MCP_NAME = 'village';
export const MCP_CONFIG_FILE = '.village-mcp.json';

export const missionDirFor = (missionId, root) =>
	path.join(missionsRoot(root), String(missionId).slice(0, 8));

/**
 * The folder a project gets inside a mission: its name, slugged, unique.
 *
 * Short and readable on purpose — the manager talks about `front/` and
 * `back/`, and the MAX_PATH budget is spent on the repository's own depth.
 */
export function folderFor(name, taken = new Set()) {
	const base =
		String(name ?? '')
			.normalize('NFD')
			.replace(/[̀-ͯ]/g, '')
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, '-')
			.replace(/^[-.]+|[-.]+$/g, '')
			.slice(0, 24) || 'projet';
	let folder = base;
	for (let i = 2; taken.has(folder); i++) folder = `${base}-${i}`;
	return folder;
}

// ----------------------------------------------------------------- prompts

const clip = (s, n) => {
	const t = String(s ?? '').replace(/\s+/g, ' ').trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** What a mission is called: its title, or the start of its brief for older ones. */
export function missionName(mission) {
	const title = String(mission?.title ?? '').trim();
	return title || clip(String(mission?.text ?? '').split('\n')[0], 80) || 'mission';
}

/** Longest title kept: it names a team on the map and a branch, not a brief. */
export const TITLE_MAX = 120;

/** The files given with the mission, for everyone in it: devs read this guide too. */
function attachmentsSection(mission) {
	let names = [];
	try {
		names = fs.readdirSync(path.join(mission.dir, ATTACHMENTS_FOLDER)).sort();
	} catch {
		return [];
	}
	if (!names.length) return [];
	return [
		'## Pièces jointes',
		'',
		'Fournies avec la mission, à consulter (images comprises) :',
		'',
		...names.map((n) => `- ${path.join(mission.dir, ATTACHMENTS_FOLDER, n)}`),
		'',
	];
}

/** The mission's CLAUDE.md: facts only, read by the manager and every dev. */
export function missionGuide({ mission, society, projects }) {
	const lines = [
		`# Mission : ${missionName(mission)}`,
		'',
		...(String(mission.title ?? '').trim() ? ['## Consigne', '', mission.text, ''] : []),
		`Société : ${society?.name ?? '?'} · branche \`${mission.branch}\` (la même dans chaque projet).`,
		'',
		'## Projets de la mission',
		'',
		...projects.map(
			(p) => `- \`${p.folder}/\` — ${p.name} (base \`${p.defaultBranch}\`, dépôt ${p.repoPath})`,
		),
		'',
		'## Organisation',
		'',
		'- Un **manager** coordonne la mission depuis ce dossier. Il ne modifie pas le code.',
		'- Chaque projet a au plus un **dev**, qui travaille uniquement dans le dossier de son projet.',
		'- Les messages du manager à un dev commencent par `[manager]`.',
		'- Le daemon prévient le manager quand un dev a fini ou est bloqué : `[dev <dossier>] …`.',
		'- Rien n’est poussé sur le remote sans que l’utilisateur le demande.',
		'',
		...attachmentsSection(mission),
	];
	return lines.join('\n');
}

/**
 * The procedures an agent must follow, as a block of its system prompt.
 *
 * Given by `--append-system-prompt` rather than the CLAUDE.md: they are
 * rules, not facts, and project rules are scoped — a dev follows its own
 * project's, not its neighbours'. The manager gets every project's, since it
 * is the one checking the work against them.
 */
export function rulesBlock({ society, projects = [] }) {
	const out = [];
	const own = rulesOf(society);
	if (own) out.push(`PROCÉDURES DE LA SOCIÉTÉ « ${society.name} » (à respecter strictement) :`, own);
	for (const p of projects) {
		const r = rulesOf(p);
		if (r) out.push(`PROCÉDURES DU PROJET « ${p.name} »${p.folder ? ` (${p.folder}/)` : ''} (à respecter strictement) :`, r);
	}
	return out.length ? ['', ...out].join('\n') : '';
}

/**
 * A society's or a project's rules: the procedures chosen from the library,
 * each under its name, then the free text written for it alone.
 */
export function rulesOf(entity) {
	const parts = (entity?.procedures ?? [])
		.filter((p) => String(p?.body ?? '').trim())
		.map((p) => `## ${p.name}\n${String(p.body).trim()}`);
	const own = String(entity?.rules ?? '').trim();
	if (own) parts.push(parts.length ? `## Règles en plus\n${own}` : own);
	return parts.join('\n\n');
}

/** A society or a project with the text of its chosen procedures. */
export function withProcedures(db, entity, kind) {
	if (!entity || !db?.societyProcedures) return entity;
	const procedures = kind === 'society' ? db.societyProcedures(entity.id) : db.projectProcedures(entity.id);
	return { ...entity, procedures };
}

export function managerPrompt({ mission, society, projects }) {
	return [
		`Tu es le MANAGER de la mission « ${missionName(mission)} » dans la société « ${society?.name ?? '?'} ».`,
		'Tu COORDONNES : tu ne modifies aucun fichier toi-même. Tu peux lire le code de tous les projets pour découper, suivre et vérifier.',
		`Les projets sont dans des sous-dossiers de ton répertoire : ${projects.map((p) => `${p.folder}/ (${p.name})`).join(', ') || 'aucun pour l’instant'}.`,
		`Pour faire travailler un projet, embauche son dev avec l’outil ${MCP_NAME} hire_dev (un seul dev par projet), en lui donnant une tâche précise et autonome. Parle-lui ensuite avec message_dev.`,
		'Tu peux aussi faire entrer dans la mission un projet de la société qui n’y est pas encore : list_projects les montre tous, et hire_dev sur l’un d’eux crée son dossier.',
		'Les devs te préviennent automatiquement : des messages « [dev <dossier>] terminé : … » ou « [dev <dossier>] bloqué : … » arrivent dans ta conversation. Ne fais pas d’attente active ; termine ton tour quand tu attends leurs retours. devs_status fait le point à la demande.',
		'Quand tout est fini, fais un résumé par projet de ce qui a été changé et de ce qui reste à vérifier. Ne pousse rien et n’ouvre pas de PR sans que l’utilisateur le demande.',
		rulesBlock({ society, projects }) &&
			'Les procédures ci-dessous s’appliquent à toute la mission : transmets-les aux devs quand c’est utile et vérifie que leur travail les respecte.',
		rulesBlock({ society, projects }),
	]
		.filter(Boolean)
		.join('\n');
}

export function devPrompt({ mission, project, folder, society = null }) {
	return [
		`Tu es le DEV du projet « ${project.name} » (dossier ${folder}/) dans la mission « ${missionName(mission)} ».`,
		'Tu travailles uniquement dans ton dossier courant. Les dossiers voisins sont les autres projets de la mission : ne les modifie pas.',
		'Un manager coordonne la mission : ses messages commencent par « [manager] ». L’utilisateur peut aussi te parler directement.',
		'Quand tu as fini une tâche, termine ton tour par un court résumé de ce que tu as changé : il est transmis au manager.',
		'Ne pousse rien sur le remote sans que l’utilisateur le demande.',
		rulesBlock({ society, projects: [{ ...project, folder }] }),
	]
		.filter(Boolean)
		.join('\n');
}

/** A legacy manager codes in its one project: it follows both sets of rules. */
export function legacyPrompt({ society, projects }) {
	return rulesBlock({ society, projects }).trim();
}

/** Where every project of a mission sits, with the facts the prompts need. */
export function missionProjectsDetailed(db, mission) {
	return db
		.missionProjects(mission.id)
		.map((mp) => {
			const p = withProcedures(db, db.project(mp.projectId), 'project');
			return p ? { ...p, folder: mp.folder, worktreePath: mp.worktreePath } : null;
		})
		.filter(Boolean);
}

/**
 * Bring the git-ignored local config (`.env.local`, `local.settings.json`…)
 * from each project's main checkout into the mission's worktrees.
 *
 * A worktree is a fresh checkout, so those files are missing, and a project
 * started there by hand runs with the wrong settings — an Expo app looking for
 * a development build that is not installed. Called whenever a workspace is
 * created, opened or woken, and once at startup for the existing ones. Never
 * overwrites a file already there: a change made in the worktree is kept.
 */
export function syncLocalConfig(db, mission) {
	if (!mission) return [];
	const copied = [];
	const done = new Set();
	const sync = (repoPath, dir) => {
		if (!repoPath || !dir || done.has(dir)) return;
		done.add(dir);
		for (const rel of copyLocalConfig(repoPath, dir)) copied.push(path.join(dir, rel));
	};
	for (const p of missionProjectsDetailed(db, mission)) sync(p.repoPath, p.worktreePath);
	// A legacy mission's member codes in its own worktree of one project.
	for (const m of db.membersOf(mission.id)) {
		if (m.projectId) sync(db.project(m.projectId)?.repoPath, m.worktreePath);
	}
	return copied;
}

/** Rewrite the mission's CLAUDE.md. Legacy missions have none of their own. */
export function writeMissionGuide(db, mission) {
	if (!mission || mission.legacy) return;
	try {
		fs.mkdirSync(mission.dir, { recursive: true });
		fs.writeFileSync(
			path.join(mission.dir, 'CLAUDE.md'),
			missionGuide({
				mission,
				society: db.society(mission.societyId),
				projects: missionProjectsDetailed(db, mission),
			}),
		);
	} catch {
		/* the guide is a convenience; its absence must not stop a hire */
	}
}

/**
 * The MCP config the manager is started with.
 *
 * Node itself is the command — `process.execPath`, not `node` from PATH — so
 * the server runs with the same runtime as the daemon, wherever it was
 * launched from.
 */
export function writeMcpConfig(mission, { port }) {
	const file = path.join(mission.dir, MCP_CONFIG_FILE);
	const config = {
		mcpServers: {
			[MCP_NAME]: {
				type: 'stdio',
				command: process.execPath,
				args: [MCP_SERVER],
				env: { VILLAGE_PORT: String(port ?? ''), VILLAGE_MISSION: mission.id },
			},
		},
	};
	fs.mkdirSync(mission.dir, { recursive: true });
	fs.writeFileSync(file, JSON.stringify(config, null, 2));
	return file;
}

/**
 * The options that give a member its role. Used at hire AND at wake: an
 * appended system prompt is not part of the resumed conversation, so a
 * session woken without it would forget it is a manager.
 */
export function roleArgs(db, member, { port } = {}) {
	const mission = db.mission(member.missionId);
	if (!mission) return [];
	const society = withProcedures(db, db.society(mission.societyId), 'society');
	const projects = missionProjectsDetailed(db, mission);
	// The village's own procedures (builtins.mjs), unless already ticked.
	const ticked = (list) => new Set(list.flatMap((e) => (e?.procedures ?? []).map((p) => p.id)));
	if (mission.legacy) {
		const auto = autoBlock(autoProcedures(db, mission, { role: 'manager', already: ticked([society, ...projects]) }));
		const prompt = [legacyPrompt({ society, projects }), auto.trim()].filter(Boolean).join('\n\n');
		return prompt ? ['--append-system-prompt', prompt] : [];
	}
	if (member.role === 'dev') {
		const project = withProcedures(db, db.project(member.projectId), 'project');
		const mp = db.missionProjects(mission.id).find((x) => x.projectId === member.projectId);
		if (!project || !mp) return [];
		const auto = autoBlock(autoProcedures(db, mission, { role: 'dev', already: ticked([society, project]) }));
		return ['--append-system-prompt', devPrompt({ mission, project, folder: mp.folder, society }) + auto];
	}
	const config = writeMcpConfig(mission, { port });
	const auto = autoBlock(autoProcedures(db, mission, { role: 'manager', already: ticked([society, ...projects]) }));
	return [
		'--mcp-config',
		config,
		'--allowedTools',
		`mcp__${MCP_NAME}`,
		'--append-system-prompt',
		managerPrompt({ mission, society, projects }) + auto,
	];
}

/**
 * The skills a manager is hired with. A mission from a ticket also gets
 * drill-me, when the library has it: its procedure may call for an interview.
 */
export function managerSkills(skills, brief, available = () => listSkills().map((s) => s.name)) {
	const list = [...new Set((skills ?? []).map(String))];
	if (!isTicketMission(brief) || list.includes(DRILL_SKILL)) return list;
	return available().includes(DRILL_SKILL) ? [...list, DRILL_SKILL] : list;
}

// --------------------------------------------------------------- workspaces

/**
 * Put one project's worktree into a mission.
 *
 * A warm spare is MOVED in (`git worktree move`, a rename) and its throwaway
 * branch renamed to the mission's: the dependencies come along, installed.
 * Without one, a fresh worktree is created on the mission's branch and
 * installed while the character already stands there, `preparing`.
 */
export async function placeProject({ db, pool, mission, project, folder, root, log = () => {} }) {
	const dest = path.join(mission.dir, folder);
	// The mission may be on a branch this repository already has: then the
	// worktree opens it, rather than starting a new one from the base.
	const existing = await findBranch(project.repoPath, mission.branch);
	const remote = existing && !existing.local ? existing.remote : null;
	const warm = pool?.claim(project.id) ?? null;
	let placed = null;

	if (warm) {
		const moved = await moveWorktree({ repoPath: project.repoPath, from: warm.worktreePath, to: dest });
		if (moved.ok) {
			if (existing) {
				// The spare keeps its installed dependencies and switches branch.
				const switched = await switchWorktree({ worktreePath: dest, branch: mission.branch, remote });
				if (switched.ok) await git(['branch', '-D', warm.branch], { cwd: dest });
				else log(`branche ${mission.branch} impossible à ouvrir dans ${project.name} (${switched.error}) : ${warm.branch} conservée`);
			} else {
				const renamed = await git(['branch', '-m', warm.branch, mission.branch], { cwd: dest });
				if (!renamed.ok) {
					// The name is taken in this repository: stay on the spare's branch
					// rather than fail — the work is what matters, not its label.
					log(`branche ${mission.branch} indisponible dans ${project.name} : ${warm.branch} conservée`);
				}
			}
			placed = { ok: true, worktreePath: dest, warm: true };
		} else {
			log(`pool ${project.name} : déplacement impossible (${moved.error}), création à froid`);
		}
	}

	if (!placed) {
		const created = existing
			? await checkoutWorktree({ repoPath: project.repoPath, dest, branch: mission.branch, remote })
			: await createWorktree({
					repoPath: project.repoPath,
					base: project.defaultBranch,
					dest,
					branch: mission.branch,
					root,
				});
		if (!created.ok) return { ok: false, error: `${project.name} : ${created.error}` };
		await runInstall(dest, log);
		placed = { ok: true, worktreePath: dest, warm: false };
	}

	db.addMissionProject({ missionId: mission.id, projectId: project.id, folder, worktreePath: dest });
	copyLocalConfig(project.repoPath, dest);
	void Promise.resolve(pool?.replenish([project])).catch(() => {});
	return { ...placed, folder };
}

// ------------------------------------------------------------------ hiring

function spawnMember({ db, ptys, member, prompt, label, port, log = () => {} }) {
	const { env } = sanitizedEnv();
	const spawned = ptys.spawn(member.id, {
		bin: resolveClaudeBin(),
		args: buildArgs({
			sessionId: member.sessionId,
			mission: prompt,
			label,
			extra: roleArgs(db, member, { port }),
		}),
		cwd: member.worktreePath,
		env,
		// The daemon created this workspace, from a repository the user added,
		// for a mission the user wrote. Clearing the folder-trust prompt asserts
		// nothing the user has not already asserted.
		autoTrust: true,
	});
	if (!spawned.ok) {
		db.updateManager(member.id, { state: 'crashed' });
		return { ok: false, error: spawned.error };
	}
	db.updateManager(member.id, { state: 'thinking', pid: spawned.pid });
	log(`${member.role === 'dev' ? 'dev' : 'manager'} lancé : ${label}`);
	return { ok: true, pid: spawned.pid };
}

/**
 * Copied in before the session starts, never after: Claude Code reads
 * `.claude/agents` and `.claude/skills` when it boots, so anything landing a
 * second late is something the session will never see.
 */
function equip(dir, { agents = [], skills = [] }, log) {
	if (agents.length) {
		const r = installInto(dir, agents);
		if (r.ok && r.installed.length) log(`sous-agents installés : ${r.installed.join(', ')}`);
	}
	if (skills.length) {
		const r = installSkills(dir, skills);
		if (r.ok && r.installed.length) log(`skills installés : ${r.installed.join(', ')}`);
	}
}

/**
 * Hire a mission's manager.
 *
 * Returns as soon as the character can appear. Worktrees are placed (warm or
 * cold) behind it while it stands `preparing`, so the village never shows a
 * frozen screen.
 */
export async function hireManager({
	db,
	pool,
	ptys,
	society,
	projectIds,
	mission,
	title = '',
	branch: chosenBranch = '',
	attachments = [],
	stash = null,
	agents = [],
	skills = [],
	root,
	port,
	log = () => {},
}) {
	const text = String(mission ?? '').trim();
	if (!text) return { ok: false, error: 'écris une mission' };
	const name = String(title ?? '').replace(/\s+/g, ' ').trim();
	if (name.length > TITLE_MAX) return { ok: false, error: `titre trop long (${TITLE_MAX} caractères max)` };
	if (!society) return { ok: false, error: 'société inconnue' };

	const ids = [...new Set((projectIds ?? []).map(String))];
	if (!ids.length) return { ok: false, error: 'choisis au moins un projet' };
	const projects = ids.map((id) => db.project(id));
	if (projects.some((p) => !p || p.societyId !== society.id)) {
		return { ok: false, error: 'projet inconnu dans cette société' };
	}

	// An existing branch, picked by the user: valid, and free in every
	// repository — git refuses to open a branch in two worktrees at once.
	const wanted = String(chosenBranch ?? '').trim();
	if (wanted) {
		if (!(await isValidBranchName(wanted, projects[0].repoPath))) return { ok: false, error: `nom de branche invalide : ${wanted}` };
		for (const p of projects) {
			const r = await listBranches(p.repoPath);
			const busy = r.ok ? r.branches.find((b) => b.name === wanted && b.inUse) : null;
			if (busy) return { ok: false, error: `${wanted} est déjà ouverte dans ${p.name} (${busy.inUse}) : ferme ce worktree ou choisis une autre branche` };
		}
	}

	// Attachments were uploaded before the mission existed: check them all
	// before creating anything, so a stale one fails cleanly.
	const staged = [...new Set((attachments ?? []).map(String))];
	if (staged.length > ATTACHMENTS_PER_MISSION) return { ok: false, error: `${ATTACHMENTS_PER_MISSION} pièces jointes au plus` };
	if (staged.length && (!stash || staged.some((id) => !stash.has(id)))) {
		return { ok: false, error: 'pièce jointe introuvable : renvoie-la' };
	}

	const missionId = newId();
	const dir = missionDirFor(missionId, root);
	if (fs.existsSync(dir)) return { ok: false, error: `dossier de mission déjà présent : ${dir}` };
	fs.mkdirSync(dir, { recursive: true });

	// The files go into the mission, and the brief says where they are.
	const files = staged.length ? stash.take(staged, dir) : [];
	const brief = [text, attachmentsBlock(files)].filter(Boolean).join('\n\n');

	// A title makes a far better branch name than the first words of a long brief.
	const branch = wanted || branchNameFor(name || text);
	db.addMission({ id: missionId, societyId: society.id, title: name, text: brief, branch, dir });
	const m = db.mission(missionId);

	const managerId = newId();
	const sessionId = newSessionId();
	db.addManager({
		id: managerId,
		missionId,
		role: 'manager',
		projectId: null,
		mission: brief,
		sessionId,
		worktreePath: dir,
		branch,
		state: 'preparing',
	});

	// Folders are decided now, in the order chosen, so a retry or a log line
	// names the same `front/` the manager will see.
	const taken = new Set();
	const plan = projects.map((p) => {
		const folder = folderFor(p.name, taken);
		taken.add(folder);
		return { project: p, folder };
	});

	void (async () => {
		const results = await Promise.all(
			plan.map(({ project, folder }) => placeProject({ db, pool, mission: m, project, folder, root, log })),
		);
		const failed = results.filter((r) => !r.ok);
		for (const f of failed) log(`mission ${text.slice(0, 30)} : ${f.error}`);
		if (failed.length === results.length) {
			db.updateManager(managerId, { state: 'crashed' });
			return;
		}
		writeMissionGuide(db, m);
		equip(dir, { agents, skills: managerSkills(skills, brief) }, log);
		spawnMember({
			db,
			ptys,
			member: db.manager(managerId),
			prompt: name ? `${name}\n\n${brief}` : brief,
			label: (name || text).slice(0, 40),
			port,
			log,
		});
	})().catch((e) => {
		log(`embauche échouée : ${e?.message ?? e}`);
		db.updateManager(managerId, { state: 'crashed' });
	});

	return { ok: true, missionId, managerId, sessionId, branch, dir, attachments: files.map((f) => f.name), preparing: true };
}

/** Find a project of the mission's society by id, folder or name. */
export function resolveProject(db, mission, ref) {
	const r = String(ref ?? '').trim();
	if (!r) return null;
	const projects = db.projectsOf(mission.societyId);
	const byId = projects.find((p) => p.id === r);
	if (byId) return byId;
	const mp = db.missionProjects(mission.id).find((x) => x.folder === r.replace(/\/+$/, ''));
	if (mp) return projects.find((p) => p.id === mp.projectId) ?? null;
	const lower = r.toLowerCase();
	return projects.find((p) => p.name.toLowerCase() === lower) ?? null;
}

/**
 * Hire a dev on one project of a mission (§3.2).
 *
 * At most one per project: two sessions writing into one worktree walk over
 * each other's edits. A project not yet in the mission gets its worktree on
 * the fly, and the mission's CLAUDE.md is rewritten to list it.
 */
export async function hireDev({
	db,
	pool,
	ptys,
	missionId,
	projectId,
	task,
	root,
	port,
	log = () => {},
}) {
	const mission = db.mission(missionId);
	if (!mission) return { ok: false, error: 'mission inconnue' };
	if (mission.legacy) {
		return { ok: false, error: 'mission héritée d’un seul dépôt : son manager code lui-même, pas de dev' };
	}
	const project = db.project(projectId);
	if (!project || project.societyId !== mission.societyId) {
		return { ok: false, error: 'projet inconnu dans cette société' };
	}

	const members = db.membersOf(missionId);
	const already = members.find((m) => m.role === 'dev' && m.projectId === project.id);
	if (already) {
		return {
			ok: false,
			error: `un dev travaille déjà sur « ${project.name} » — parle-lui plutôt`,
			devId: already.id,
		};
	}

	const text = String(task ?? '').trim();
	const existing = db.missionProjects(missionId).find((x) => x.projectId === project.id);
	const folder =
		existing?.folder ?? folderFor(project.name, new Set(db.missionProjects(missionId).map((x) => x.folder)));
	const worktreePath = existing?.worktreePath ?? path.join(mission.dir, folder);

	const devId = newId();
	const sessionId = newSessionId();
	db.addManager({
		id: devId,
		missionId,
		role: 'dev',
		projectId: project.id,
		mission: text || `dev ${project.name}`,
		sessionId,
		worktreePath,
		branch: mission.branch,
		state: 'preparing',
	});

	const start = () => {
		equip(worktreePath, { agents: db.projectAgents(project.id), skills: db.projectSkills(project.id) }, log);
		return spawnMember({
			db,
			ptys,
			member: db.manager(devId),
			prompt: text,
			label: `dev ${project.name}`,
			port,
			log,
		});
	};

	if (existing) {
		const r = start();
		if (!r.ok) return r;
		return { ok: true, devId, sessionId, folder, worktreePath, project: project.name };
	}

	void (async () => {
		const placed = await placeProject({ db, pool, mission, project, folder, root, log });
		if (!placed.ok) {
			log(placed.error);
			db.updateManager(devId, { state: 'crashed' });
			return;
		}
		writeMissionGuide(db, mission);
		start();
	})().catch((e) => {
		log(`embauche du dev échouée : ${e?.message ?? e}`);
		db.updateManager(devId, { state: 'crashed' });
	});

	return { ok: true, devId, sessionId, folder, worktreePath, project: project.name, preparing: true };
}

// ---------------------------------------------------------------- dismissal

/**
 * What deleting a mission's worktrees would lose, per project.
 *
 * Grouped, so one confirmation lists every project at stake instead of the
 * user answering the same question once per repository.
 */
export async function missionLosses(db, mission) {
	const losses = [];
	for (const p of missionProjectsDetailed(db, mission)) {
		if (!fs.existsSync(p.worktreePath)) continue;
		const dirty = await isDirty(p.worktreePath);
		if (dirty.ok && dirty.dirty) {
			losses.push({ folder: p.folder, project: p.name, reason: 'dirty', count: dirty.count });
			continue;
		}
		const merged = await isMerged({ repoPath: p.repoPath, branch: mission.branch, base: p.defaultBranch });
		if (merged.ok && !merged.merged) {
			losses.push({ folder: p.folder, project: p.name, reason: 'unmerged', count: merged.ahead });
		}
	}
	return losses;
}

const describeLoss = (l) =>
	`${l.project} : ${l.count} ${l.reason === 'dirty' ? 'fichier(s) non commités' : 'commit(s) non fusionnés'}`;

/**
 * Delete a mission's worktrees and directory. Branches stay in every
 * repository: only the checkouts go. Callers check `missionLosses` first.
 */
export async function removeMissionWorkspace({ db, mission, reaper, root }) {
	for (const p of missionProjectsDetailed(db, mission)) {
		const removed = await removeWorktree({
			repoPath: p.repoPath,
			worktreePath: p.worktreePath,
			force: true,
			root,
		});
		if (removed.queuedForDeletion) reaper?.enqueue(removed.queuedForDeletion);
	}
	// The mission directory itself — guide, MCP config, the manager's .claude —
	// only for a real mission directory, never for a legacy one that may be
	// anything, and only under the missions root.
	const mroot = path.resolve(missionsRoot(root));
	const dir = path.resolve(mission.dir);
	if (!mission.legacy && dir.startsWith(mroot + path.sep) && fs.existsSync(dir)) {
		const gc = gcRoot(root);
		fs.mkdirSync(gc, { recursive: true });
		const doomed = path.join(gc, crypto.randomBytes(4).toString('hex'));
		try {
			fs.renameSync(dir, doomed);
			reaper?.enqueue(doomed);
		} catch {
			reaper?.enqueue(dir);
		}
	}
	db.removeMission(mission.id);
}

/**
 * Dismiss a member (§3.4).
 *
 * - A dev alone: its session stops and it leaves. The worktree stays — it
 *   belongs to the mission, and the manager may hire another dev on it.
 * - The manager alone (`withDevs` false, the default): only the manager goes.
 * - The manager `withDevs`: the whole team goes at once.
 *
 * Whoever leaves LAST closes the mission: its worktrees are deleted, behind the
 * usual guard — refused while anything would be lost, unless `force`.
 * `onLeave(id)` runs before each session is killed, so the daemon can stop a
 * preview or a shell holding files in the directory about to be removed.
 */
export async function dismissMember({
	db,
	ptys,
	reaper,
	managerId,
	withDevs = false,
	force = false,
	root,
	onLeave = () => {},
	onClose = async () => {},
}) {
	const member = db.manager(managerId);
	if (!member) return { ok: false, error: 'membre inconnu' };
	const mission = db.mission(member.missionId);
	if (!mission) return { ok: false, error: 'mission inconnue' };

	const members = db.membersOf(mission.id);
	const leaving = member.role === 'manager' && withDevs ? members : [member];
	const leavingIds = new Set(leaving.map((m) => m.id));
	const closes = members.every((m) => leavingIds.has(m.id));

	if (closes && !force) {
		const losses = await missionLosses(db, mission);
		if (losses.length) {
			return {
				ok: false,
				needsConfirm: true,
				reason: losses[0].reason,
				count: losses.reduce((n, l) => n + l.count, 0),
				details: losses.map(describeLoss),
				error: losses.map(describeLoss).join(' · '),
			};
		}
	}

	for (const m of leaving) {
		try {
			onLeave(m.id);
		} catch {
			/* a preview that will not stop must not keep the member */
		}
		ptys.kill(m.id);
	}

	if (closes) {
		// Archived while its worktrees and conversations are still there. A
		// mission that cannot be archived still closes: the user asked for it.
		try {
			await onClose(mission);
		} catch {
			/* the history is a record, never a reason to keep a mission open */
		}
		await removeMissionWorkspace({ db, mission, reaper, root });
	} else {
		for (const m of leaving) db.removeManager(m.id);
	}
	return {
		ok: true,
		removed: [...leavingIds],
		missionClosed: closes,
		branch: mission.branch,
	};
}

// ------------------------------------------------------------ what changed

/**
 * The worktrees a member's diff is about.
 *
 * A dev, or a legacy manager, works in one worktree: paths stay as they are.
 * A coordinating manager answers for the whole mission: every project, each
 * path prefixed with its folder — `front/src/app.ts`, `back/api/orders.py`.
 */
export function memberTargets(db, member) {
	const mission = db.mission(member.missionId);
	if (!mission) return [];
	const detailed = missionProjectsDetailed(db, mission);
	if (member.projectId) {
		const p = detailed.find((x) => x.id === member.projectId) ?? (() => {
			const proj = db.project(member.projectId);
			return proj ? { ...proj, folder: '', worktreePath: member.worktreePath } : null;
		})();
		return p ? [{ prefix: '', worktreePath: member.worktreePath, base: p.defaultBranch, folder: p.folder }] : [];
	}
	return detailed.map((p) => ({
		prefix: `${p.folder}/`,
		worktreePath: p.worktreePath,
		base: p.defaultBranch,
		folder: p.folder,
	}));
}

export async function memberChanges(db, member, { range = 'all' } = {}) {
	const targets = memberTargets(db, member);
	if (!targets.length) return { ok: false, error: 'aucun projet dans cette mission' };
	const files = [];
	for (const t of targets) {
		const r = await changedFiles({ worktreePath: t.worktreePath, base: t.base, range });
		if (!r.ok) continue;
		for (const f of r.files) files.push({ ...f, path: t.prefix + f.path });
	}
	files.sort((a, b) => a.path.localeCompare(b.path));
	return { ok: true, base: targets.length === 1 ? targets[0].base : 'base de chaque projet', files };
}

export async function memberTree(db, member, { range = 'all' } = {}) {
	const targets = memberTargets(db, member);
	if (!targets.length) return { ok: false, error: 'aucun projet dans cette mission' };
	const files = [];
	let truncated = false;
	let total = 0;
	for (const t of targets) {
		const r = await projectTree({ worktreePath: t.worktreePath, base: t.base, range });
		if (!r.ok) continue;
		truncated ||= r.truncated;
		total += r.total;
		for (const f of r.files) files.push({ ...f, path: t.prefix + f.path });
	}
	return {
		ok: true,
		base: targets.length === 1 ? targets[0].base : 'base de chaque projet',
		files,
		truncated,
		total,
	};
}

/** The commits of the mission's branch, every project, newest first. */
export async function memberCommits(db, member) {
	const targets = memberTargets(db, member);
	if (!targets.length) return { ok: false, error: 'aucun projet dans cette mission' };
	const commits = [];
	for (const t of targets) {
		for (const c of await branchCommits({ worktreePath: t.worktreePath, base: t.base })) {
			commits.push({ ...c, folder: t.prefix ? t.folder : '' });
		}
	}
	commits.sort((a, b) => b.date.localeCompare(a.date));
	return { ok: true, commits };
}

/** The project a mission-relative path is in, and the path inside it. */
function targetFor(db, member, rel) {
	if (typeof rel !== 'string' || !rel) return null;
	const t = memberTargets(db, member).find((x) => (x.prefix ? rel.startsWith(x.prefix) : true));
	return t ? { t, inner: rel.slice(t.prefix.length) } : null;
}

export async function memberFileDiff(db, member, rel, { full = false, range = 'all' } = {}) {
	const at = targetFor(db, member, rel);
	if (!at) return { ok: false, error: 'chemin hors de la mission' };
	const r = await fileDiff({ worktreePath: at.t.worktreePath, base: at.t.base, rel: at.inner, full, range });
	return r.ok ? { ...r, path: rel } : r;
}

/** A file of the mission, to edit it in the diff explorer. */
export function memberReadFile(db, member, rel) {
	const at = targetFor(db, member, rel);
	if (!at) return { ok: false, error: 'chemin hors de la mission' };
	const r = readWorkFile({ worktreePath: at.t.worktreePath, rel: at.inner });
	return r.ok ? { ...r, path: rel } : r;
}

/** Save a file edited in the diff explorer, unless it changed since it was read. */
export function memberWriteFile(db, member, rel, content, hash) {
	const at = targetFor(db, member, rel);
	if (!at) return { ok: false, error: 'chemin hors de la mission' };
	const r = writeWorkFile({ worktreePath: at.t.worktreePath, rel: at.inner, content, hash });
	return r.ok ? { ...r, path: rel } : r;
}

export async function memberSummary(db, member) {
	const targets = memberTargets(db, member);
	if (!targets.length) return { ok: false, error: 'aucun projet dans cette mission' };
	if (targets.length === 1 && !targets[0].prefix) {
		return summarise({ worktreePath: targets[0].worktreePath, base: targets[0].base });
	}
	const out = { ok: true, stat: '', files: [], commits: [], workingStat: '', untracked: [], dirty: false, dirtyCount: 0 };
	for (const t of targets) {
		const s = await summarise({ worktreePath: t.worktreePath, base: t.base });
		if (s.stat) out.stat += `── ${t.folder}/\n${s.stat}\n`;
		if (s.workingStat) out.workingStat += `── ${t.folder}/\n${s.workingStat}\n`;
		out.files.push(...s.files.map((f) => t.prefix + f));
		out.commits.push(...s.commits.map((c) => `[${t.folder}] ${c}`));
		out.untracked.push(...s.untracked.map((f) => t.prefix + f));
		out.dirty ||= s.dirty;
		out.dirtyCount += s.dirtyCount;
	}
	return out;
}

// ------------------------------------------------------------ talking to one

/**
 * Type a message into a session as if pasted.
 *
 * Bracketed paste, so a multi-line message arrives as ONE message rather than
 * each newline submitting a fragment; Enter follows a beat later, once the
 * TUI has taken the paste in.
 */
export function pasteInto(ptys, id, text, { delayMs = 300 } = {}) {
	if (!ptys.has(id)) return false;
	const body = String(text ?? '').replace(/\r\n?/g, '\n');
	ptys.write(id, `\x1b[200~${body}\x1b[201~`);
	const t = setTimeout(() => ptys.write(id, '\r'), delayMs);
	t.unref?.();
	return true;
}

export { clip };
