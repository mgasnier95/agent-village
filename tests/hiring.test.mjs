import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
	classifyScreen,
	permissionLabel,
	squash,
	stripAnsi,
	createPtyPool,
	TRUST_PATTERNS,
	trustCursor,
	PERMISSION_PATTERNS,
} from '../src/claude/pty.mjs';
import {
	resolveClaudeBin,
	sanitizedEnv,
	buildArgs,
	newSessionId,
	environmentReport,
} from '../src/claude/session.mjs';
import { detectInstall, createPool, stopManager } from '../src/model/hiring.mjs';
import { hireManager, dismissMember } from '../src/model/missions.mjs';
import { openDb } from '../src/store/db.mjs';
import { git } from '../src/git/repo.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-hire-'));

// ------------------------------------------------------- screen classification

// Verbatim from the L0 capture, escapes and all.
const TRUST_SCREEN =
	'Accessing workspace: C:\\work\\demo Quick safety check: Is this a project you ' +
	'created or one you trust? ❯ 1. Yes, I trust this folder 2. No, exit ' +
	'Enter to confirm · Esc to cancel';
const PERMISSION_SCREEN =
	'Bash command curl -sS https://example.com -o out.html Fetch example.com ' +
	'This command requires approval Do you want to proceed? ❯ 1. Yes ' +
	'2. Yes, and don’t ask again for: curl * 3. No Esc to cancel · Tab to amend';

test('the trust prompt is recognised', () => {
	assert.equal(classifyScreen(TRUST_SCREEN), 'trust');
});

test('the permission prompt is recognised', () => {
	assert.equal(classifyScreen(PERMISSION_SCREEN), 'permission');
});

test('a working screen is not a prompt', () => {
	assert.equal(classifyScreen('Channelling… (2s · ↓4 tokens) esc to interrupt'), null);
	assert.equal(classifyScreen(''), null);
});

test('matching runs on a whitespace-stripped projection', () => {
	// The TUI positions the cursor instead of emitting spaces, so the screen
	// genuinely reads "Entertoconfirm". A pattern with spaces never matches.
	assert.ok(squash('Enter to  confirm').includes('Entertoconfirm'));
	assert.equal(classifyScreen(TRUST_SCREEN.replace(/ /g, '')), 'trust');
});

test('the curly apostrophe is honoured — a straight one would never match', () => {
	assert.ok(PERMISSION_PATTERNS.some((re) => re.source.includes('’')));
	assert.equal(classifyScreen(PERMISSION_SCREEN.replace(/’/g, "'")), 'permission',
		'other patterns must still carry it');
});

test('ANSI escapes are stripped before matching', () => {
	const dressed = `\x1b[32m${TRUST_SCREEN}\x1b[0m\x1b]0;title\x07`;
	assert.equal(classifyScreen(dressed), 'trust');
	assert.ok(!stripAnsi(dressed).includes('\x1b'));
});

test('only the current screen is classified, never the whole history', () => {
	// The bug this prevents: once a prompt had appeared, every later state
	// found it again in the buffer and reported a permanent block.
	const history = PERMISSION_SCREEN + ' '.repeat(50) + 'x'.repeat(4000) + ' all done, working now';
	assert.equal(classifyScreen(history), null);
});

test('the permission label names the command at issue', () => {
	assert.match(permissionLabel(PERMISSION_SCREEN), /curl/);
	assert.equal(typeof permissionLabel('nothing here'), 'string');
});

test('trust and permission patterns do not overlap', () => {
	assert.ok(!TRUST_PATTERNS.some((re) => re.test(squash(PERMISSION_SCREEN))));
	assert.ok(!PERMISSION_PATTERNS.some((re) => re.test(squash(TRUST_SCREEN))));
});

// ------------------------------------------------------------------- session

test('every CLAUDE_CODE_ variable is stripped', () => {
	const { env, dropped } = sanitizedEnv({
		PATH: '/usr/bin',
		CLAUDE_CODE_CHILD_SESSION: '1',
		CLAUDE_CODE_SESSION_ID: 'x',
		claude_code_lowercase: 'y',
		CLAUDE_BIN: 'keep-me',
	});
	assert.equal(dropped, 3, 'case-insensitive prefix match');
	assert.equal(env.PATH, '/usr/bin');
	assert.equal(env.CLAUDE_BIN, 'keep-me', 'only the CLAUDE_CODE_ prefix goes');
	assert.ok(!('CLAUDE_CODE_CHILD_SESSION' in env));
});

test('the launch never bypasses permissions', () => {
	const args = buildArgs({ sessionId: 'uuid', mission: 'do a thing', label: 'thing' });
	const joined = args.join(' ');
	// Bypassing would remove the permission prompts, and with them half the
	// blockers this product exists to show.
	assert.ok(!joined.includes('dangerously'), joined);
	assert.ok(!joined.includes('bypassPermissions'), joined);
	assert.ok(joined.includes('--permission-mode auto'));
	assert.equal(args[0], '--session-id');
	assert.equal(args[1], 'uuid');
	assert.equal(args[args.length - 1], 'do a thing');
});

test('the session id is imposed, not discovered', () => {
	const a = newSessionId();
	const b = newSessionId();
	assert.notEqual(a, b);
	assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test('a long mission does not blow up the session label', () => {
	const args = buildArgs({ sessionId: 'u', mission: 'x'.repeat(500), label: 'y'.repeat(500) });
	assert.ok(args[3].length <= 60);
});

test('the executable resolves to something spawnable', () => {
	const bin = resolveClaudeBin();
	assert.ok(typeof bin === 'string' && bin.length > 0);
	if (process.platform === 'win32' && bin !== 'claude') {
		assert.ok(bin.endsWith('.exe'), `${bin} is a shim, not spawnable through a PTY`);
	}
	assert.ok(typeof environmentReport().droppedEnvVars === 'number');
});

// ------------------------------------------------------------- install probe

test('the install command is detected from the lockfile', () => {
	const d = scratch();
	assert.equal(detectInstall(d), null, 'no package.json, nothing to install');
	fs.writeFileSync(path.join(d, 'package.json'), '{}');
	assert.equal(detectInstall(d), null, 'no lockfile, no assumption');
	fs.writeFileSync(path.join(d, 'pnpm-lock.yaml'), '');
	assert.equal(detectInstall(d)[0], 'pnpm');
});

// -------------------------------------------------------------------- hiring

async function makeSociety() {
	// One society holding one project: the smallest mission there is.
	const repo = scratch();
	await git(['init', '-q', '-b', 'main'], { cwd: repo });
	await git(['config', 'user.email', 'dev@example.com'], { cwd: repo });
	await git(['config', 'user.name', 'dev'], { cwd: repo });
	fs.writeFileSync(path.join(repo, 'a.txt'), 'x\n');
	await git(['add', '-A'], { cwd: repo });
	await git(['commit', '-q', '-m', 'init'], { cwd: repo });

	const db = openDb(path.join(scratch(), 'v.db'));
	db.addSociety({ id: 'soc00001', name: 'demo' });
	const society = db.society('soc00001');
	const project = { id: 'prj00001', societyId: society.id, name: 'demo', repoPath: repo, defaultBranch: 'main' };
	db.addProject(project);
	const root = scratch();
	return { db, society, project, root, repo };
}

/** The workspace is placed behind the character: wait for the spawn. */
async function settle(ptys, n = 1) {
	for (let i = 0; i < 200 && ptys.spawned.length < n; i++) {
		await new Promise((r) => setTimeout(r, 25));
	}
}

/** Hire a manager on the society's one project and wait until it runs. */
async function hire({ db, ptys, society, project, mission, root, agents, skills }) {
	const r = await hireManager({
		db, pool: null, ptys, society, projectIds: [project.id], mission, agents, skills, root,
	});
	if (r.ok) await settle(ptys, ptys.spawned.length + 1);
	const mp = r.ok ? db.missionProjects(r.missionId)[0] : null;
	return { ...r, worktreePath: mp?.worktreePath };
}

/** A PTY pool that records instead of spawning: hiring is what is under test. */
function fakePtys() {
	const spawned = [];
	return {
		spawned,
		spawn(id, opts) {
			spawned.push({ id, ...opts });
			return { ok: true, pid: 1000 + spawned.length };
		},
		kill: () => true,
		write: () => true,
		resize: () => true,
		buffer: () => '',
		has: () => true,
		isBlocked: () => false,
	};
}

test('a mission becomes a manager with its own workspace and branch', async () => {
	const { db, society, project, root } = await makeSociety();
	const ptys = fakePtys();
	const r = await hire({ db, ptys, society, project, mission: 'ajouter le login', root });
	assert.equal(r.ok, true, r.error);
	assert.match(r.branch, /^village\/ajouter-le-login-/);
	assert.ok(fs.existsSync(r.worktreePath));
	assert.equal(db.managers().length, 1);
});

/*
 * Subagent templates are copied in BEFORE the session spawns, because Claude
 * Code reads `.claude/agents` when it boots: a template landing a second late
 * is a template the manager never sees.
 */
test('the chosen subagent templates land in the workspace before the session starts', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'av-hag-'));
	process.env.USERPROFILE = home;
	process.env.HOME = home;
	const agents = await import('../src/model/agents.mjs');
	agents.saveTemplate({ name: 'relecteur', description: 'relit', body: 'Tu relis.' });
	agents.saveTemplate({ name: 'ignore-moi', description: 'non choisi', body: 'x' });

	const { db, society, project, root } = await makeSociety();

	/** Records what existed on disk at the moment of the spawn. */
	let agentsAtSpawn = [];
	const base = fakePtys();
	const ptys = {
		...base,
		spawn: (id, opts) => {
			try {
				agentsAtSpawn = fs.readdirSync(path.join(opts.cwd, '.claude', 'agents'));
			} catch {
				agentsAtSpawn = [];
			}
			return base.spawn(id, opts);
		},
	};

	const r = await hire({
		db,
		ptys,
		society,
		project,
		mission: 'avec des sous-agents',
		agents: ['relecteur'],
		root,
	});
	assert.equal(r.ok, true, r.error);

	assert.deepEqual(agentsAtSpawn, ['relecteur.md'], 'installé avant le spawn, et lui seul');
	// The manager's own selection lands where the manager runs: the mission root.
	assert.match(
		fs.readFileSync(path.join(r.dir, '.claude', 'agents', 'relecteur.md'), 'utf8'),
		/Tu relis/,
	);
});

/** Same contract for skills, and the bundle has to travel with them. */
test('the chosen skills land whole in the workspace before the session starts', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'av-hsk-'));
	process.env.USERPROFILE = home;
	process.env.HOME = home;
	const skills = await import('../src/model/skills.mjs');
	skills.saveSkill({ name: 'deploiement', description: 'déploie', body: 'Lance scripts/go.sh.' });
	skills.saveSkill({ name: 'ignore-moi', description: 'non choisi', body: 'x' });
	// A skill is a directory: what it carries must arrive with it.
	fs.mkdirSync(path.join(skills.skillsDir(), 'deploiement', 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(skills.skillsDir(), 'deploiement', 'scripts', 'go.sh'), 'echo go');

	const { db, society, project, root } = await makeSociety();

	let skillsAtSpawn = [];
	const base = fakePtys();
	const ptys = {
		...base,
		spawn: (id, opts) => {
			try {
				skillsAtSpawn = fs.readdirSync(path.join(opts.cwd, '.claude', 'skills'));
			} catch {
				skillsAtSpawn = [];
			}
			return base.spawn(id, opts);
		},
	};

	const r = await hire({
		db,
		ptys,
		society,
		project,
		mission: 'avec des skills',
		skills: ['deploiement'],
		root,
	});
	assert.equal(r.ok, true, r.error);

	assert.deepEqual(skillsAtSpawn, ['deploiement'], 'installé avant le spawn, et lui seul');
	assert.equal(
		fs.readFileSync(path.join(r.dir, '.claude', 'skills', 'deploiement', 'scripts', 'go.sh'), 'utf8'),
		'echo go',
	);
});

test('hiring without templates leaves the workspace untouched', async () => {
	const { db, society, project, root } = await makeSociety();
	const r = await hire({ db, ptys: fakePtys(), society, project, mission: 'sans agents', root });
	assert.equal(r.ok, true, r.error);
	for (const dir of [r.dir, r.worktreePath]) {
		assert.equal(fs.existsSync(path.join(dir, '.claude', 'agents')), false);
		assert.equal(fs.existsSync(path.join(dir, '.claude', 'skills')), false);
	}
});

test('an empty mission is refused', async () => {
	const { db, society, project, root } = await makeSociety();
	const r = await hire({ db, ptys: fakePtys(), society, project, mission: '   ', root });
	assert.equal(r.ok, false);
	assert.match(r.error, /mission/);
});

test('two simultaneous hires never share a session or a workspace', async () => {
	// The race that `--session-id` exists to prevent.
	const { db, society, project, root } = await makeSociety();
	const ptys = fakePtys();
	const [a, b] = await Promise.all([
		hire({ db, ptys, society, project, mission: 'feature a', root }),
		hire({ db, ptys, society, project, mission: 'feature b', root }),
	]);
	assert.equal(a.ok, true, a.error);
	assert.equal(b.ok, true, b.error);
	assert.notEqual(a.sessionId, b.sessionId);
	assert.notEqual(a.managerId, b.managerId);
	assert.notEqual(a.worktreePath, b.worktreePath);
	assert.notEqual(a.branch, b.branch);
	assert.equal(db.managers().length, 2);
});

test('the spawn carries a sanitised environment and the trust clearance', async () => {
	const { db, society, project, root } = await makeSociety();
	const ptys = fakePtys();
	await hire({ db, ptys, society, project, mission: 'check env', root });
	for (let i = 0; i < 40 && ptys.spawned.length === 0; i++) {
		await new Promise((r) => setTimeout(r, 50));
	}
	const s = ptys.spawned[0];
	assert.ok(s, 'nothing was spawned');
	assert.ok(!('CLAUDE_CODE_CHILD_SESSION' in s.env));
	assert.equal(s.autoTrust, true, 'the folder-trust prompt must be cleared for our own workspace');
	assert.ok(s.args.includes('--permission-mode'));
});

test('stopping a manager leaves its workspace and branch alone', async () => {
	const { db, society, project, root } = await makeSociety();
	const r = await hire({ db, ptys: fakePtys(), society, project, mission: 'work', root });
	const stopped = stopManager({ db, ptys: fakePtys(), managerId: r.managerId });
	assert.equal(stopped.ok, true);
	assert.ok(fs.existsSync(r.worktreePath), 'stopping is not dismissing');
	assert.equal(db.managers().length, 1);
});

test('dismissing refuses to discard uncommitted work', async () => {
	const { db, society, project, root } = await makeSociety();
	const r = await hire({ db, ptys: fakePtys(), society, project, mission: 'work', root });
	fs.writeFileSync(path.join(r.worktreePath, 'a.txt'), 'uncommitted\n');
	const d = await dismissMember({ db, ptys: fakePtys(), managerId: r.managerId, root });
	assert.equal(d.ok, false);
	assert.equal(d.needsConfirm, true);
	assert.equal(db.managers().length, 1, 'the manager must survive a refused dismissal');
});

test('a forced dismissal removes the manager and queues the disk work', async () => {
	const { db, society, project, root } = await makeSociety();
	const r = await hire({ db, ptys: fakePtys(), society, project, mission: 'work', root });
	fs.writeFileSync(path.join(r.worktreePath, 'a.txt'), 'lost\n');
	const queued = [];
	const d = await dismissMember({
		db, ptys: fakePtys(), reaper: { enqueue: (p) => queued.push(p) },
		managerId: r.managerId, force: true, root,
	});
	assert.equal(d.ok, true, d.error);
	assert.equal(db.managers().length, 0);
});

// ---------------------------------------------------------------------- pool

test('the pool prepares a spare and hands it over instantly', async () => {
	const { project, root } = await makeSociety();
	const pool = createPool({ root, size: 1 });
	pool.replenish([project]);
	for (let i = 0; i < 100 && pool.count(project.id) === 0; i++) {
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.equal(pool.count(project.id), 1, 'no spare was prepared');

	const t0 = performance.now();
	const claimed = pool.claim(project.id);
	const ms = performance.now() - t0;
	assert.ok(claimed, 'claim returned nothing');
	assert.ok(ms < 20, `claiming took ${ms.toFixed(1)}ms — it must be instant`);
	assert.equal(pool.count(project.id), 0, 'the spare must not be handed out twice');
});

test('claiming from an empty pool yields null rather than throwing', () => {
	const pool = createPool({ root: scratch() });
	assert.equal(pool.claim('nobody'), null);
	assert.equal(pool.count('nobody'), 0);
});

test('the pool adopts spares left by a previous run instead of rebuilding', async () => {
	// The leak this closes: the pool is in-memory, so every restart used to
	// ignore prepared workspaces and pay for another full install.
	const { project, root, db } = await makeSociety();
	const first = createPool({ root, size: 1 });
	first.replenish([project]);
	for (let i = 0; i < 100 && first.count(project.id) === 0; i++) {
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.equal(first.count(project.id), 1);

	// A brand new pool, as after a daemon restart.
	const second = createPool({ root, size: 1 });
	assert.equal(second.count(project.id), 0, 'a fresh pool starts empty');
	await second.adopt([project], { managers: db.managers() });
	assert.equal(second.count(project.id), 1, 'the existing spare was not adopted');
});

test('adoption ignores workspaces a manager already owns', async () => {
	const { db, society, project, root } = await makeSociety();
	const pool = createPool({ root, size: 1 });
	pool.replenish([project]);
	for (let i = 0; i < 100 && pool.count(project.id) === 0; i++) {
		await new Promise((r) => setTimeout(r, 50));
	}
	const claimed = pool.claim(project.id);
	await hire({ db, ptys: fakePtys(), society, project, mission: 'owned', root });

	const fresh = createPool({ root, size: 1 });
	await fresh.adopt([project], {
		managers: [...db.managers(), { worktreePath: claimed.worktreePath }],
	});
	assert.equal(fresh.count(project.id), 0, 'a claimed workspace must not be handed out again');
});

test('surplus spares are reported rather than kept', async () => {
	const { project, root, db } = await makeSociety();
	const big = createPool({ root, size: 3 });
	big.replenish([project]);
	big.replenish([project]);
	for (let i = 0; i < 120 && big.count(project.id) < 1; i++) {
		await new Promise((r) => setTimeout(r, 50));
	}
	const surplus = [];
	const small = createPool({ root, size: 0 });
	await small.adopt([project], {
		managers: db.managers(),
		onSurplus: (_s, spare) => surplus.push(spare.worktreePath),
	});
	assert.ok(surplus.length >= 1, 'every spare is surplus when size is 0');
});

// Outside a git repository (a mission root), the prompt opens on "No, exit".
const TRUST_SCREEN_PLAIN =
	'Accessing workspace: /Users/x/.av/m/52638ea0 Quick safety check: Is this a ' +
	'project you created or one you trust? ❯ No, exit Yes, I trust this folder ' +
	'Enter to confirm · Esc to cancel';

test('the unnumbered trust prompt of a plain folder is recognised', () => {
	assert.equal(classifyScreen(TRUST_SCREEN_PLAIN), 'trust');
});

test('the trust cursor is read from the latest frame', () => {
	assert.equal(trustCursor(TRUST_SCREEN), 'yes');
	assert.equal(trustCursor(TRUST_SCREEN_PLAIN), 'no');
	// After an arrow key the TUI redraws only the changed lines.
	assert.equal(trustCursor(TRUST_SCREEN_PLAIN + '\x1b(B No, exit ❯ Yes, I trust this folder'), 'yes');
	assert.equal(trustCursor('nothing'), null);
});

test('a generic confirmation dialog is not taken for the trust prompt', () => {
	assert.equal(classifyScreen('Use this MCP server? ❯ 1. Yes 2. No Enter to confirm · Esc to cancel'), null);
});
