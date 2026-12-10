import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';

import {
	isAllowedHost,
	isAllowedOrigin,
	isInside,
	admit,
	canonicalPath,
} from '../src/daemon/security.mjs';
import { openDb } from '../src/store/db.mjs';
import { createServer } from '../src/daemon/http.mjs';
import { buildWorld, colorFor, worldFingerprint } from '../src/model/world.mjs';

const PORT = 7999;
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-'));

// -------------------------------------------------------------- host / origin

test('the Host allowlist accepts only loopback', () => {
	assert.ok(isAllowedHost(`127.0.0.1:${PORT}`, PORT));
	assert.ok(isAllowedHost(`localhost:${PORT}`, PORT));
	assert.ok(isAllowedHost(`LOCALHOST:${PORT}`, PORT), 'host is case-insensitive');
	assert.ok(isAllowedHost(`[::1]:${PORT}`, PORT));
});

test('DNS rebinding is refused: the connection is local, the Host is not', () => {
	// The attack resolves an attacker domain to 127.0.0.1, so the socket really
	// is loopback. Only the Host header betrays it.
	assert.equal(isAllowedHost(`evil.example.com:${PORT}`, PORT), false);
	assert.equal(isAllowedHost(`127.0.0.1.evil.com:${PORT}`, PORT), false);
	assert.equal(isAllowedHost(`127.0.0.1:${PORT + 1}`, PORT), false, 'wrong port');
	assert.equal(isAllowedHost('', PORT), false);
	assert.equal(isAllowedHost(undefined, PORT), false);
});

test('the Origin allowlist blocks other pages', () => {
	assert.ok(isAllowedOrigin(`http://127.0.0.1:${PORT}`, PORT));
	assert.equal(isAllowedOrigin('https://evil.example.com', PORT), false);
	assert.equal(isAllowedOrigin(`http://127.0.0.1:${PORT + 1}`, PORT), false);
});

test('an absent Origin is tolerated — browsers omit it on same-origin GET', () => {
	// Requiring it turned every real page request into a 403 while every curl
	// test passed, because the tests sent a header no browser sends.
	assert.ok(isAllowedOrigin(undefined, PORT));
	assert.ok(isAllowedOrigin('', PORT));
	assert.equal(isAllowedOrigin(undefined, PORT, { required: true }), false, 'opt-in still works');
});

// ------------------------------------------------------------------ admission

test('admit refuses on host first, then origin', () => {
	const base = { port: PORT };
	const req = (headers, method = 'GET') => ({ headers, method, url: '/api/world' });
	assert.equal(admit(req({ host: 'evil.com' }), base).status, 403);
	assert.equal(
		admit(req({ host: `127.0.0.1:${PORT}`, origin: 'https://evil.com' }), base).status,
		403,
	);
	assert.equal(
		admit(req({ host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` }), base),
		null,
	);
});

test('admit accepts the exact request a browser makes: no Origin at all', () => {
	// The regression that shipped once: this is what Chrome sends for a
	// same-origin GET, and it was answered with 403 for the daemon's whole life.
	assert.equal(
		admit({ headers: { host: `127.0.0.1:${PORT}` }, method: 'GET', url: '/api/world' }, { port: PORT }),
		null,
	);
});

/*
 * With the session token gone, this is what replaces it. A hostile page can
 * send a form POST without Origin — it cannot read the reply, but a hire or a
 * removal is damaging for its side effect alone. Requiring Origin on writes
 * costs the real page nothing, because browsers attach it to every method
 * other than GET and HEAD.
 */
test('a write without Origin is refused, a read without Origin is not', () => {
	const host = { host: `127.0.0.1:${PORT}` };
	assert.equal(admit({ headers: host, method: 'GET', url: '/api/world' }, { port: PORT }), null);
	assert.equal(
		admit({ headers: host, method: 'POST', url: '/api/send' }, { port: PORT }).status,
		403,
		'a POST must prove its origin',
	);
	assert.equal(
		admit(
			{
				headers: { ...host, origin: `http://127.0.0.1:${PORT}` },
				method: 'POST',
				url: '/api/send',
			},
			{ port: PORT },
		),
		null,
	);
});

// ---------------------------------------------------------------- path guard

test('path containment resolves before comparing', () => {
	const root = path.resolve('/work/demo');
	assert.ok(isInside(path.join(root, 'a', 'b.txt'), root));
	assert.ok(isInside(root, root));
	assert.equal(isInside(path.join(root, '..', 'secret'), root), false);
	assert.equal(isInside('/work/demo-evil/x', root), false, 'prefix match is not containment');
});

/*
 * The drive letter's case is not ours to choose: `cwd` comes from whatever
 * shell started the session, so the same directory arrives as both `C:\…` and
 * `c:\…`. Compared as strings they are two different places — which is how one
 * branch rendered as two worktrees, five agents under one and two under the
 * other. Windows filesystems are case-insensitive; the comparison must be too.
 */
test('on Windows the drive letter case does not make two different paths', (t) => {
	if (process.platform !== 'win32') return t.skip('sémantique propre à Windows');
	assert.ok(isInside('c:\\Projets\\demo\\src', 'C:\\Projets\\demo'));
	assert.ok(isInside('C:\\Projets\\demo', 'c:\\Projets\\demo'));
	assert.equal(canonicalPath('C:\\Projets\\Demo'), canonicalPath('c:\\projets\\demo'));
	// Containment must still refuse a sibling that merely shares a prefix.
	assert.equal(isInside('c:\\Projets\\demo-evil\\x', 'C:\\Projets\\demo'), false);
});

// ---------------------------------------------------------------------- store

/** A society with one project and one mission, the smallest full shape. */
function seed(db, { soc = 's1', proj = 'p1', repo = 'C:/work/demo' } = {}) {
	db.addSociety({ id: soc, name: `soc ${soc}` });
	db.addProject({ id: proj, societyId: soc, name: 'demo', repoPath: repo, defaultBranch: 'main' });
}

test('the store round-trips societies, projects, missions and members', () => {
	const db = openDb(path.join(scratch(), 'v.db'));
	seed(db);
	assert.equal(db.societies().length, 1);
	assert.equal(db.projectByPath('C:/work/demo').name, 'demo');
	assert.equal(db.projectsOf('s1').length, 1);

	db.addMission({ id: 'mi1', societyId: 's1', text: 'do a thing', branch: 'village/thing-abc123', dir: 'C:/av/m/mi1' });
	db.addMissionProject({ missionId: 'mi1', projectId: 'p1', folder: 'demo', worktreePath: 'C:/av/m/mi1/demo' });
	db.addManager({
		id: 'm1',
		missionId: 'mi1',
		role: 'manager',
		mission: 'do a thing',
		sessionId: 'uuid-1',
		worktreePath: 'C:/av/m/mi1',
		branch: 'village/thing-abc123',
		state: 'preparing',
	});
	db.addManager({
		id: 'd1',
		missionId: 'mi1',
		role: 'dev',
		projectId: 'p1',
		mission: 'dev demo',
		sessionId: 'uuid-2',
		worktreePath: 'C:/av/m/mi1/demo',
		branch: 'village/thing-abc123',
	});
	assert.equal(db.managersOf('s1').length, 2);
	assert.equal(db.membersOf('mi1').find((m) => m.id === 'd1').role, 'dev');
	assert.equal(db.manager('d1').societyId, 's1', 'a member knows its society through its mission');
	db.updateManager('m1', { state: 'working', pid: 42 });
	assert.equal(db.manager('m1').state, 'working');
	assert.equal(db.manager('m1').pid, 42);
	assert.deepEqual(db.missionsUsing('p1'), ['mi1']);

	// Cascade: dropping a society must not leave orphan projects or members.
	db.removeSociety('s1');
	assert.equal(db.managers().length, 0);
	assert.equal(db.projects().length, 0);
	assert.equal(db.missions().length, 0);
	db.close();
});

/*
 * A society's selection goes to its MANAGERS; a project's to the DEVS working
 * in it. An Angular expert has no business being proposed on a Rust back.
 */
test('society and project selections are kept apart', () => {
	const db = openDb(path.join(scratch(), 'v.db'));
	seed(db);
	db.addProject({ id: 'p2', societyId: 's1', name: 'back', repoPath: 'C:/work/back', defaultBranch: 'main' });

	assert.deepEqual(db.societyAgents('s1'), [], 'aucune affectation au départ');
	db.setSocietyAgents('s1', ['relecteur', 'archi']);
	db.setProjectAgents('p1', ['angular']);
	db.setProjectSkills('p1', ['deploiement', 'a11y']);
	assert.deepEqual(db.societyAgents('s1'), ['archi', 'relecteur'], 'triés');
	assert.deepEqual(db.projectAgents('p1'), ['angular']);
	assert.deepEqual(db.projectSkills('p1'), ['a11y', 'deploiement']);
	assert.deepEqual(db.projectAgents('p2'), [], 'les projets ne partagent rien');

	// The UI sends the set it wants, so saving replaces rather than merges.
	db.setProjectAgents('p1', []);
	assert.deepEqual(db.projectAgents('p1'), []);

	const w = buildWorld({ db });
	assert.deepEqual(w.societies[0].agents, ['archi', 'relecteur']);
	assert.deepEqual(w.societies[0].projects.find((p) => p.id === 'p1').skills, ['a11y', 'deploiement']);

	db.removeProject('p1');
	assert.deepEqual(db.projectSkills('p1'), [], 'a removed project takes its selection with it');
	db.close();
});

test('the same template can serve several societies', () => {
	const db = openDb(path.join(scratch(), 'v.db'));
	db.addSociety({ id: 's1', name: 'a' });
	db.addSociety({ id: 's2', name: 'b' });
	db.setSocietyAgents('s1', ['partage']);
	db.setSocietyAgents('s2', ['partage']);
	assert.deepEqual(db.societyAgents('s1'), ['partage']);
	assert.deepEqual(db.societyAgents('s2'), ['partage']);
	db.close();
});

test('a project belongs to one society only: a duplicate repo path is rejected', () => {
	const db = openDb(path.join(scratch(), 'v.db'));
	seed(db, { repo: 'C:/work/x' });
	db.addSociety({ id: 's2', name: 'b' });
	assert.throws(() =>
		db.addProject({ id: 'p2', societyId: 's2', name: 'b', repoPath: 'C:/work/x', defaultBranch: 'main' }),
	);
	db.close();
});

/*
 * The one-repository model, migrated. Ids are kept on purpose: an old society
 * id names the pool's directory on disk, an old manager id names its PTY.
 */
test('a database from the one-repository model migrates without losing anything', async () => {
	const file = path.join(scratch(), 'old.db');
	const { DatabaseSync } = await import('node:sqlite');
	const old = new DatabaseSync(file);
	old.exec(`
		CREATE TABLE societies (id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL UNIQUE,
		  origin TEXT, default_branch TEXT NOT NULL, created_at INTEGER NOT NULL);
		CREATE TABLE managers (id TEXT PRIMARY KEY, society_id TEXT NOT NULL REFERENCES societies(id) ON DELETE CASCADE,
		  mission TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, worktree_path TEXT NOT NULL, branch TEXT NOT NULL,
		  pid INTEGER, state TEXT NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER);
		CREATE TABLE society_agents (society_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (society_id, name));
		CREATE TABLE society_skills (society_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (society_id, name));
		INSERT INTO societies VALUES ('front01', 'front', '/w/front', NULL, 'main', 1);
		INSERT INTO societies VALUES ('back001', 'back', '/w/back', 'git@x:y.git', 'develop', 2);
		INSERT INTO managers VALUES ('mgr001', 'front01', 'le login', 'sess-1', '/av/w/front01/mgr001', 'village/login-abc', NULL, 'idle', 3, NULL);
		INSERT INTO society_agents VALUES ('front01', 'angular');
		INSERT INTO society_skills VALUES ('back001', 'deploiement');
	`);
	old.close();

	const db = openDb(file);
	assert.equal(db.migration.migrated, true);
	const societies = db.societies();
	assert.equal(societies.length, 1, 'every old repository lands in one default society');
	assert.equal(societies[0].name, 'Mon village');

	const projects = db.projects();
	assert.deepEqual(projects.map((p) => p.id).sort(), ['back001', 'front01'], 'ids are kept');
	assert.equal(db.project('back001').defaultBranch, 'develop');
	assert.equal(db.project('back001').origin, 'git@x:y.git');
	assert.deepEqual(db.projectAgents('front01'), ['angular']);
	assert.deepEqual(db.projectSkills('back001'), ['deploiement']);

	const m = db.manager('mgr001');
	assert.ok(m, 'the old manager survives');
	assert.equal(m.role, 'manager');
	assert.equal(m.projectId, 'front01', 'a legacy manager codes in its one project');
	assert.equal(m.sessionId, 'sess-1');
	const mission = db.mission(m.missionId);
	assert.equal(mission.legacy, true);
	assert.equal(mission.dir, '/av/w/front01/mgr001', 'its directory is its worktree');
	assert.equal(db.missionProjects(mission.id)[0].projectId, 'front01');
	db.close();

	// Opening again is a no-op: the migration runs once.
	const again = openDb(file);
	assert.equal(again.migration.migrated, false);
	assert.equal(again.projects().length, 2);
	again.close();
});

// ---------------------------------------------------------------------- world

test('the world is built without a store and never throws', () => {
	const w = buildWorld({ db: null, sinceMs: 1 });
	assert.ok(Array.isArray(w.societies));
	assert.ok(w.counts);
});

test('the fingerprint ignores time so an idle fleet emits no patch', () => {
	const w1 = { now: 1, societies: [{ managers: [{ ageMs: 10, state: 'idle' }] }] };
	const w2 = { now: 2, societies: [{ managers: [{ ageMs: 99, state: 'idle' }] }] };
	assert.equal(worldFingerprint(w1), worldFingerprint(w2));
});

test('the fingerprint changes when a state does', () => {
	const w1 = { now: 1, societies: [{ managers: [{ ageMs: 10, state: 'idle' }] }] };
	const w2 = { now: 1, societies: [{ managers: [{ ageMs: 10, state: 'working' }] }] };
	assert.notEqual(worldFingerprint(w1), worldFingerprint(w2));
});

test('colours are stable per key', () => {
	assert.equal(colorFor('abc'), colorFor('abc'));
	assert.ok(typeof colorFor('abc') === 'string');
});

/*
 * The village shows what it runs, and nothing else.
 *
 * Sessions started outside the app used to be projected too, each project
 * folder becoming a read-only society. Claude Code keeps a transcript per
 * session for seven days, so a week of ordinary work turned into a crowd of
 * finished, undriveable characters — one project alone contributed seven —
 * and the pool's own deleted workspaces came back as societies named
 * `spare336`. A society is a repository you added; what it contains is
 * worktrees with their managers.
 */
test('a session the app did not start is not projected at all', () => {
	// No store at all: whatever transcripts exist on this machine, none of them
	// is owned, so the world is empty rather than full of strangers.
	const w = buildWorld({ db: null });
	assert.deepEqual(w.societies, []);
	assert.equal(w.counts.total, 0);
});

test('a society with no manager still appears — that is where hiring starts', () => {
	const db = openDb(path.join(scratch(), 'v.db'));
	db.addSociety({ id: 's1', name: 'demo' });
	db.addProject({ id: 'p1', societyId: 's1', name: 'demo', repoPath: 'C:/work/demo', defaultBranch: 'main' });
	const w = buildWorld({ db });
	assert.equal(w.societies.length, 1);
	assert.equal(w.societies[0].managers.length, 0);
	assert.equal(w.societies[0].projects.length, 1);
	db.close();
});

/*
 * A hire places worktrees for tens of seconds before Claude writes a line.
 * The member is on screen anyway, `preparing` — and with its role, so a dev
 * lands in its project's building from the first frame.
 */
test('a member with no transcript yet is projected while it is being prepared', () => {
	const db = openDb(path.join(scratch(), 'v.db'));
	db.addSociety({ id: 's1', name: 'demo' });
	db.addProject({ id: 'p1', societyId: 's1', name: 'front', repoPath: 'C:/work/front', defaultBranch: 'main' });
	db.addMission({ id: 'mi1', societyId: 's1', text: 'login', branch: 'village/login-abc123', dir: 'C:/av/m/mi1' });
	db.addMissionProject({ missionId: 'mi1', projectId: 'p1', folder: 'front', worktreePath: 'C:/av/m/mi1/front' });
	db.addManager({ id: 'd1', missionId: 'mi1', role: 'dev', projectId: 'p1', mission: 'dev front', sessionId: 'none-1', worktreePath: 'C:/av/m/mi1/front', branch: 'village/login-abc123', state: 'preparing' });
	const w = buildWorld({ db, livePtys: new Set() });
	const d = w.societies[0].managers[0];
	assert.equal(d.state, 'preparing');
	assert.equal(d.role, 'dev');
	assert.equal(d.folder, 'front');
	assert.equal(d.projectName, 'front');
	assert.equal(w.societies[0].missions[0].projects[0].folder, 'front');
	db.close();
});

/*
 * A session that quit before writing a line (the trust prompt answered "No")
 * is idle with no transcript. It stays on screen, as an orphan to wake:
 * hiding it made a stopped manager look fired.
 */
test('a stopped member with no transcript stays on screen as an orphan', () => {
	const db = openDb(path.join(scratch(), 'v.db'));
	db.addSociety({ id: 's1', name: 'demo' });
	db.addProject({ id: 'p1', societyId: 's1', name: 'front', repoPath: 'C:/work/front', defaultBranch: 'main' });
	db.addMission({ id: 'mi1', societyId: 's1', text: 'login', branch: 'village/login-abc123', dir: 'C:/av/m/mi1' });
	db.addMissionProject({ missionId: 'mi1', projectId: 'p1', folder: 'front', worktreePath: 'C:/av/m/mi1/front' });
	db.addManager({ id: 'm1', missionId: 'mi1', role: 'manager', mission: 'login', sessionId: 'none-2', worktreePath: 'C:/av/m/mi1', branch: 'village/login-abc123', state: 'idle' });
	const w = buildWorld({ db, livePtys: new Set() });
	const m = w.societies[0].managers[0];
	assert.equal(m.id, 'm1');
	assert.equal(m.state, 'orphan');
	assert.equal(m.driveable, true);
	db.close();
});

// ----------------------------------------------------------------- http layer

async function withServer(fn) {
	const srv = createServer({
		port: PORT,
		getWorld: () => ({ now: 1, societies: [], counts: { total: 0 } }),
		onMessage: (m) => ({ echo: m?.type ?? null }),
	});
	await srv.listen();
	try {
		await fn({ srv, base: `http://127.0.0.1:${PORT}` });
	} finally {
		await srv.close();
	}
}

const good = () => ({
	host: `127.0.0.1:${PORT}`,
	origin: `http://127.0.0.1:${PORT}`,
});

/**
 * Raw request — fetch() forbids setting Host, so a rebinding attack cannot be
 * simulated through it. A socket can, and that is exactly what the attacker's
 * browser does anyway.
 */
function rawRequest({ host, extra = [] }) {
	return new Promise((resolve, reject) => {
		const sock = net.connect(PORT, '127.0.0.1', () => {
			sock.write(
				[`GET /api/world HTTP/1.1`, `Host: ${host}`, ...extra, 'Connection: close', '', ''].join(
					'\r\n',
				),
			);
		});
		let data = '';
		sock.setTimeout(4000, () => {
			sock.destroy();
			reject(new Error('timeout'));
		});
		sock.on('data', (d) => (data += d));
		sock.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0)));
		sock.on('error', reject);
	});
}

test('the API refuses a forged Host — the DNS rebinding defence', async () => {
	await withServer(async () => {
		// The socket is genuinely loopback; only the Host header is hostile.
		assert.equal(
			await rawRequest({
				host: 'evil.example.com',
				extra: [`Origin: http://127.0.0.1:${PORT}`],
			}),
			403,
		);
		// Same request with an honest Host goes through, proving the refusal
		// above came from the Host check and nothing else.
		assert.equal(
			await rawRequest({
				host: `127.0.0.1:${PORT}`,
				extra: [`Origin: http://127.0.0.1:${PORT}`],
			}),
			200,
		);
	});
});

test('a same-origin GET carries no Origin at all — and must be accepted', async () => {
	// Faithful reproduction of what Chrome sends. Every fetch()-based test in
	// this file attaches an Origin header, which is why they all passed while
	// the real page got 403 on every single call.
	await withServer(async () => {
		assert.equal(await rawRequest({ host: `127.0.0.1:${PORT}` }), 200);
	});
});

test('a cross-origin GET is still refused — there the browser does send Origin', async () => {
	await withServer(async () => {
		assert.equal(
			await rawRequest({
				host: `127.0.0.1:${PORT}`,
				extra: ['Origin: https://evil.example.com'],
			}),
			403,
		);
	});
});

test('the API refuses a foreign Origin', async () => {
	await withServer(async ({ base }) => {
		const r = await fetch(`${base}/api/world`, {
			headers: { ...good(), origin: 'https://evil.example.com' },
		});
		assert.equal(r.status, 403);
	});
});

/*
 * What now stands where the session token stood. A POST that carries no Origin
 * is a forged simple request: it cannot read the reply, but `manager:hire` or
 * `society:remove` would already have happened by then.
 */
test('a POST without Origin is refused, while the same POST with one is not', async () => {
	await withServer(async ({ base }) => {
		const forged = await fetch(`${base}/api/send`, {
			method: 'POST',
			headers: { host: `127.0.0.1:${PORT}`, 'content-type': 'application/json' },
			body: JSON.stringify({ type: 'ping' }),
		});
		assert.equal(forged.status, 403);

		const honest = await fetch(`${base}/api/send`, {
			method: 'POST',
			headers: { ...good(), 'content-type': 'application/json' },
			body: JSON.stringify({ type: 'ping' }),
		});
		assert.equal(honest.status, 200);
	});
});

test('a properly authorised call succeeds', async () => {
	await withServer(async ({ base }) => {
		const r = await fetch(`${base}/api/world`, { headers: good() });
		assert.equal(r.status, 200);
		const body = await r.json();
		assert.ok(Array.isArray(body.societies));
	});
});

test('POST /api/send reaches the handler', async () => {
	await withServer(async ({ base }) => {
		const r = await fetch(`${base}/api/send`, {
			method: 'POST',
			headers: { ...good(), 'content-type': 'application/json' },
			body: JSON.stringify({ type: 'ping' }),
		});
		assert.deepEqual(await r.json(), { echo: 'ping' });
	});
});

test('static assets are served, and traversal is refused', async () => {
	await withServer(async ({ base }) => {
		const ok = await fetch(base, { headers: { host: `127.0.0.1:${PORT}` } });
		assert.equal(ok.status, 200);
		assert.ok((await ok.text()).includes('Agent'));

		const evil = await fetch(`${base}/../../package.json`, {
			headers: { host: `127.0.0.1:${PORT}` },
		});
		assert.ok(evil.status === 403 || evil.status === 404, `got ${evil.status}`);
	});
});

test('the SSE stream opens with a world event and broadcasts', async () => {
	await withServer(async ({ srv, base }) => {
		const ac = new AbortController();
		const res = await fetch(`${base}/api/stream`, { headers: good(), signal: ac.signal });
		assert.equal(res.status, 200);
		const reader = res.body.getReader();
		const first = new TextDecoder().decode((await reader.read()).value);
		assert.ok(first.includes('event: world'), first.slice(0, 80));

		srv.broadcast('alert', { hello: true });
		let seen = '';
		for (let i = 0; i < 3 && !seen.includes('event: alert'); i++) {
			seen += new TextDecoder().decode((await reader.read()).value);
		}
		assert.ok(seen.includes('event: alert'), seen.slice(0, 120));
		ac.abort();
	});
});
