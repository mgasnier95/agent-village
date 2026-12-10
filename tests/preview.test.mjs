/**
 * Running the project, so it can be looked at.
 *
 * Two things are worth testing and one of them is hard. The easy one is the
 * detection and the URL parsing — pure functions over text. The hard one is
 * that a started server is really started and a stopped one is really gone:
 * on Windows the process is a `cmd.exe` shim with node underneath, and killing
 * only the shim leaves a server holding a port forever. So one test runs an
 * actual project, on an actual port, and then checks the port comes back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

import {
	createPreviews,
	detectDev,
	findUrl,
	freePort,
	portTaken,
	runArgs,
	wantsPortFlag,
	launchPlan,
	copyLocalConfig,
} from '../src/model/preview.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-pv-'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A project whose `dev` script is whatever node code is handed in. */
function fakeProject(source) {
	const dir = scratch();
	fs.writeFileSync(
		path.join(dir, 'package.json'),
		JSON.stringify({ name: 'faux-projet', private: true, scripts: { dev: 'node serveur.mjs' } }),
		'utf8',
	);
	fs.writeFileSync(path.join(dir, 'serveur.mjs'), source, 'utf8');
	return dir;
}

/** Poll until the condition holds, or give up with the reason in the message. */
async function until(fn, deadlineMs, what) {
	const stop = Date.now() + deadlineMs;
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() > stop) throw new Error(`délai dépassé : ${what}`);
		await sleep(120);
	}
}

// --------------------------------------------------------------- detection

test('the start script is detected in the order a human would try', () => {
	const dir = scratch();
	const write = (scripts) =>
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts }), 'utf8');

	write({ build: 'x', start: 'y', dev: 'z' });
	assert.equal(detectDev(dir).script, 'dev', 'dev passe avant start');

	write({ build: 'x', start: 'y' });
	assert.equal(detectDev(dir).script, 'start');

	write({ build: 'x', preview: 'y', serve: 'z' });
	assert.equal(detectDev(dir).script, 'serve', 'serve passe avant preview');
});

test('a project with nothing to launch is refused by name, not guessed at', () => {
	const dir = scratch();
	fs.writeFileSync(
		path.join(dir, 'package.json'),
		JSON.stringify({ scripts: { build: 'tsc', test: 'vitest' } }),
		'utf8',
	);
	const r = detectDev(dir);
	assert.equal(r.ok, false);
	// Naming what the project does have is what makes the refusal actionable.
	assert.match(r.error, /build, test/);
});

test('a directory without package.json says exactly that', () => {
	const r = detectDev(scratch());
	assert.equal(r.ok, false);
	assert.match(r.error, /package\.json/);
});

test('the package manager comes from the lockfile', () => {
	const dir = scratch();
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'x' } }));
	assert.equal(detectDev(dir).manager, 'npm');
	fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
	assert.equal(detectDev(dir).manager, 'pnpm');
});

/*
 * Found on a real project, not in theory: `ng serve` ignores PORT and goes to
 * 4200 whatever we hand it. Two Angular societies in the village then fight
 * over one port — the exact collision the free-port allocation exists to
 * prevent — and the loser dies with `Port 4200 is already in use` after asking
 * an interactive question nobody can answer.
 */
test('the servers that ignore PORT are told on the command line instead', () => {
	assert.equal(wantsPortFlag('ng serve'), true);
	assert.equal(wantsPortFlag('ng serve --configuration development'), true);
	assert.equal(wantsPortFlag('ionic serve'), true);
	assert.equal(wantsPortFlag('vite'), true);
	assert.equal(wantsPortFlag('next dev'), true);

	// And nothing else: appending an unknown flag to an arbitrary script is how
	// you break the scripts that were working.
	assert.equal(wantsPortFlag('node server.mjs'), false);
	assert.equal(wantsPortFlag('tsx watch src/index.ts'), false);
	assert.equal(wantsPortFlag('ng build --watch'), false, 'build n’est pas serve');
});

/*
 * ONLY NPM EATS THE `--`.
 *
 * Found in real use, not reasoned about: pnpm forwards the separator to the
 * script as a literal argument, so `next dev --turbopack -- --port 62040` made
 * Next read `--port` as the name of the project directory and die with
 * "no such directory: …\--port".
 */
test('the port flag is handed over the way each package manager expects', () => {
	const line = 'next dev --turbopack';
	assert.deepEqual(runArgs({ manager: 'npm', script: 'dev', line, port: 3001 }), [
		'run', 'dev', '--', '--port', '3001',
	]);
	assert.deepEqual(runArgs({ manager: 'pnpm', script: 'dev', line, port: 3001 }), [
		'run', 'dev', '--port', '3001',
	]);
	assert.deepEqual(runArgs({ manager: 'yarn', script: 'dev', line, port: 3001 }), [
		'run', 'dev', '--port', '3001',
	]);

	// A script nobody can pass a port to is run exactly as written.
	assert.deepEqual(
		runArgs({ manager: 'npm', script: 'dev', line: 'node server.mjs', port: 3001 }),
		['run', 'dev'],
	);
});

// ------------------------------------------------------------------- URLs

test('the announced URL is found whatever the framework’s layout', () => {
	assert.equal(findUrl('  ➜  Local:   http://localhost:5173/'), 'http://localhost:5173/');
	assert.equal(findUrl('- Local: http://localhost:3000'), 'http://localhost:3000/');
	assert.equal(
		findUrl('  Local:   \u001b[32mhttp://localhost:4200/\u001b[0m'),
		'http://localhost:4200/',
		'les codes couleur ne cachent pas l’URL',
	);
	assert.equal(findUrl('Server running at http://127.0.0.1:8080/app'), 'http://127.0.0.1:8080/app');
});

/*
 * The bug reported from real use, in one assertion.
 *
 * `ng serve` binds `localhost`, which on Windows means `::1` and nothing else.
 * Tidying the announced host into `127.0.0.1` produced a link to a port where
 * that server had never listened: green screen, dead tab.
 */
test('the announced host is kept — localhost is not 127.0.0.1', () => {
	const line =
		'** Angular Live Development Server is listening on localhost:56691, ' +
		'open your browser on http://localhost:56691/ **';
	assert.equal(findUrl(line), 'http://localhost:56691/');
});

test('only the addresses a browser cannot follow are rewritten', () => {
	// `http://0.0.0.0:3000` fails when clicked; `localhost` reaches it.
	assert.equal(findUrl('listening on http://0.0.0.0:3000'), 'http://localhost:3000/');
});

test('text without a local URL yields nothing rather than a wrong link', () => {
	assert.equal(findUrl('compiled successfully in 340ms'), null);
	assert.equal(findUrl('see https://vitejs.dev/guide/ for help'), null);
});

test('a free port is free', async () => {
	const p = await freePort();
	assert.ok(p > 1024);
	assert.equal(await portTaken(p), false);
});

// -------------------------------------------------------------- lifecycle

test('starting refuses a target that does not exist', async () => {
	const previews = createPreviews();
	assert.equal((await previews.start({ id: 'a', dir: 'C:/nexiste/pas' })).ok, false);
	assert.equal((await previews.start({ id: '', dir: scratch() })).ok, false);
});

test('stopping something that was never started is not an error', () => {
	const previews = createPreviews();
	assert.deepEqual(createPreviews().stop('jamais'), { ok: true, stopped: false });
	assert.equal(previews.status('jamais'), null);
});

/**
 * The real thing: a project, a server, a port, and a kill that reaches it.
 *
 * The fake project listens on `PORT` and announces itself the way Vite does,
 * which is the whole contract this module depends on.
 */
test('a project is started, announces its URL, and is really gone once stopped', async (t) => {
	const dir = fakeProject(
		[
			"import http from 'node:http';",
			'const port = Number(process.env.PORT);',
			"http.createServer((_, res) => res.end('ok')).listen(port, '127.0.0.1', () => {",
			'  console.log(`  ➜  Local:   http://localhost:${port}/`);',
			'});',
		].join('\n'),
	);

	const previews = createPreviews();
	t.after(() => previews.killAll());

	const started = await previews.start({ id: 'm1', dir, label: 'faux' });
	assert.equal(started.ok, true, started.error);
	assert.equal(started.preview.state, 'starting', 'la réponse ne fait pas attendre le serveur');

	// npm on Windows is slow to boot; the URL is what we are waiting for.
	const live = await until(
		() => {
			const s = previews.status('m1');
			return s?.state === 'running' ? s : null;
		},
		40_000,
		`le serveur n’a jamais annoncé son URL — ${JSON.stringify(previews.status('m1')?.output)}`,
	);

	assert.equal(live.url, `http://localhost:${live.port}/`, 'le port imposé est celui utilisé');
	assert.equal(live.guessed, false, 'annoncé, pas supposé');
	assert.equal(await portTaken(live.port), true);

	// Starting again returns the same server rather than a second one.
	const again = await previews.start({ id: 'm1', dir });
	assert.equal(again.already, true);
	assert.equal(again.preview.port, live.port);

	previews.stop('m1');
	assert.equal(previews.status('m1').state, 'stopped');
	assert.equal(previews.status('m1').url, null);

	// The point of killing the tree: the port must actually come back.
	await until(async () => !(await portTaken(live.port)), 15_000, 'le port est resté pris');
});

/*
 * A server that prints nothing is still a server. The port it was handed is
 * knocked on, and answering counts as announcing — the URL is then inferred,
 * and says so.
 */
test('a silent server is found by knocking on its port', async (t) => {
	const dir = fakeProject(
		[
			"import http from 'node:http';",
			"http.createServer((_, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');",
		].join('\n'),
	);

	const previews = createPreviews({ probeMs: 300, announceMs: 20_000 });
	t.after(() => previews.killAll());

	await previews.start({ id: 'silencieux', dir });
	const live = await until(
		() => {
			const s = previews.status('silencieux');
			return s?.url ? s : null;
		},
		40_000,
		'le port n’a jamais répondu',
	);

	assert.equal(live.state, 'running');
	assert.equal(live.guessed, true, 'déduit du port, et annoncé comme tel');
	assert.equal(live.url, `http://localhost:${live.port}/`);
});

/*
 * The port usually opens a beat before the banner is printed, so the URL is
 * routinely inferred first and confirmed a moment later. Leaving it labelled
 * "deduced" after the server has said it out loud is a small lie, and this is
 * also what lets a server that listens elsewhere correct us.
 */
test('an announcement outranks the probe that beat it', async (t) => {
	const dir = fakeProject(
		[
			"import http from 'node:http';",
			'const port = Number(process.env.PORT);',
			"http.createServer((_, res) => res.end('ok')).listen(port, '127.0.0.1', () => {",
			'  setTimeout(() => console.log(`  ➜  Local:   http://localhost:${port}/`), 900);',
			'});',
		].join('\n'),
	);

	const previews = createPreviews({ probeMs: 200, announceMs: 20_000 });
	t.after(() => previews.killAll());

	await previews.start({ id: 'tardif', dir });
	await until(() => previews.status('tardif')?.guessed === true, 40_000, 'jamais déduit');
	await until(
		() => previews.status('tardif')?.guessed === false,
		20_000,
		'l’annonce n’a pas corrigé la déduction',
	);
	assert.equal(previews.status('tardif').state, 'running');
});

/*
 * The case that made this state exist: plenty of `dev` scripts are a CLI, a
 * watcher or a build. Handing out `http://127.0.0.1:<port>` for one of those
 * is a green link to a refused connection, which reads as a broken app rather
 * than as a project that was never a website.
 */
test('a dev script that serves nothing is reported as such, not linked', async (t) => {
	const dir = fakeProject('setTimeout(() => {}, 30000); console.log("watching for changes…");');

	const previews = createPreviews({ probeMs: 300, announceMs: 2_500 });
	t.after(() => previews.killAll());

	await previews.start({ id: 'cli', dir });
	const rec = await until(
		() => {
			const s = previews.status('cli');
			return s?.state === 'headless' ? s : null;
		},
		30_000,
		'jamais arrivé à headless',
	);

	assert.equal(rec.url, null, 'aucun lien inventé');
	assert.match(rec.output.join('\n'), /watching for changes/, 'sa sortie reste lisible');
	previews.stop('cli');
});

/*
 * The bug this exists to prevent, reported from real use: the screen went
 * green, the tab opened, and the browser said "ce site est inaccessible".
 * An announcement is a claim about the future; a connection is a fact.
 */
test('an announced URL nobody answers never turns the screen green', async (t) => {
	const dead = await freePort();
	const dir = fakeProject(
		[
			`console.log('  ➜  Local:   http://localhost:${dead}/');`,
			'setTimeout(() => {}, 30000);',
		].join('\n'),
	);

	const previews = createPreviews({ probeMs: 200, announceMs: 2_000 });
	t.after(() => previews.killAll());

	await previews.start({ id: 'menteur', dir });
	const rec = await until(
		() => {
			const s = previews.status('menteur');
			return s?.state === 'headless' ? s : null;
		},
		30_000,
		'aurait dû finir headless',
	);
	assert.equal(rec.url, null, 'une URL annoncée mais morte n’est pas un lien');
	previews.stop('menteur');
});

/*
 * The other half of the same rule: a server that announces a port it really
 * listens on is believed, even when that is not the port we handed it — which
 * is what an `ng serve` ignoring PORT actually does.
 */
test('an announced URL that answers elsewhere is believed', async (t) => {
	const elsewhere = await freePort();
	const dir = fakeProject(
		[
			"import http from 'node:http';",
			`const port = ${elsewhere};`,
			"http.createServer((_, res) => res.end('ok')).listen(port, '127.0.0.1', () => {",
			'  console.log(`  ➜  Local:   http://localhost:${port}/`);',
			'});',
		].join('\n'),
	);

	const previews = createPreviews({ probeMs: 200, announceMs: 20_000 });
	t.after(() => previews.killAll());

	const started = await previews.start({ id: 'ailleurs', dir });
	assert.notEqual(started.preview.port, elsewhere, 'le port imposé n’est pas celui utilisé');

	const rec = await until(
		() => {
			const s = previews.status('ailleurs');
			return s?.state === 'running' ? s : null;
		},
		40_000,
		'jamais confirmé',
	);
	assert.equal(rec.url, `http://localhost:${elsewhere}/`);
	assert.equal(rec.guessed, false, 'annoncé et vérifié');
});

/*
 * A process you cannot see is a process you cannot stop.
 *
 * `headless` was not counted as live, so a second click on a project whose
 * `dev` script serves nothing spawned another one beside the first — and the
 * first, no longer recorded, could never be killed again.
 */
test('a project that serves nothing is still running, and is not started twice', async (t) => {
	const dir = fakeProject('setTimeout(() => {}, 30000); console.log("watching…");');

	const previews = createPreviews({ probeMs: 300, announceMs: 1_500 });
	t.after(() => previews.killAll());

	const first = await previews.start({ id: 'cli', dir });
	await until(
		() => previews.status('cli')?.state === 'headless',
		30_000,
		'jamais arrivé à headless',
	);

	const second = await previews.start({ id: 'cli', dir });
	assert.equal(second.already, true, 'il tourne déjà, on ne le relance pas');
	assert.equal(second.preview.port, first.preview.port, 'et surtout : pas un second processus');

	// And it can be turned off, which is the whole point of counting it as live.
	assert.equal(previews.stop('cli').stopped, true);
	assert.equal(previews.status('cli').state, 'stopped');
});

test('a one-shot dev script that finishes is stopped, not failed', async (t) => {
	const dir = fakeProject('console.log("build terminé");');
	const previews = createPreviews({ probeMs: 300, announceMs: 20_000 });
	t.after(() => previews.killAll());

	await previews.start({ id: 'oneshot', dir });
	const rec = await until(
		() => {
			const s = previews.status('oneshot');
			return s && s.state !== 'starting' ? s : null;
		},
		30_000,
		'le script n’a jamais rendu la main',
	);
	assert.equal(rec.state, 'stopped', 'sortir avec 0 est un travail fini, pas un échec');
	assert.equal(rec.exitCode, 0);
});

test('a dev script that crashes is a failure, with its output kept', async (t) => {
	const dir = fakeProject('console.error("Error: Cannot find module \'introuvable\'");process.exit(1);');
	const previews = createPreviews({ probeMs: 300, announceMs: 20_000 });
	t.after(() => previews.killAll());

	await previews.start({ id: 'casse', dir });
	const rec = await until(
		() => {
			const s = previews.status('casse');
			return s?.state === 'failed' ? s : null;
		},
		30_000,
		'l’échec n’a jamais été rapporté',
	);
	assert.match(rec.output.join('\n'), /Cannot find module/);
});

test('two targets never share a port', async (t) => {
	const previews = createPreviews();
	t.after(() => previews.killAll());

	const dir = scratch();
	// Short-lived on purpose: what is asserted is the allocation, and a fake
	// server left running for a minute would hold this test process open.
	fs.writeFileSync(
		path.join(dir, 'package.json'),
		JSON.stringify({ scripts: { dev: 'node -e "setTimeout(()=>{},1500)"' } }),
		'utf8',
	);

	const a = await previews.start({ id: 'a', dir });
	const b = await previews.start({ id: 'b', dir });
	assert.equal(a.ok, true);
	assert.equal(b.ok, true);
	assert.notEqual(a.preview.port, b.preview.port);
});

// ------------------------------------------------ expo, .NET, config locale

test('expo start reçoit --port : il ignore PORT et bloque sur une question', () => {
	assert.equal(wantsPortFlag('expo start'), true);
	assert.deepEqual(runArgs({ manager: 'npm', script: 'start', line: 'expo start', port: 8090 }), [
		'run', 'start', '--', '--port', '8090',
	]);
});

test('une Azure Function se lance avec func start sur le port donné', () => {
	const dir = scratch();
	fs.mkdirSync(path.join(dir, 'Api'));
	fs.writeFileSync(path.join(dir, 'Api', 'Api.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><AzureFunctionsVersion>v4</AzureFunctionsVersion></PropertyGroup></Project>');
	fs.writeFileSync(path.join(dir, 'Api', 'host.json'), '{}');
	fs.mkdirSync(path.join(dir, 'ApiTests'));
	fs.writeFileSync(path.join(dir, 'ApiTests', 'ApiTests.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>');
	const plan = launchPlan(dir, 7071);
	assert.equal(plan.ok, true);
	assert.equal(plan.bin, 'func');
	assert.deepEqual(plan.args, ['start', '--port', '7071']);
	assert.equal(plan.cwd, path.join(dir, 'Api'));
});

test('un projet ASP.NET se lance avec dotnet run --urls', () => {
	const dir = scratch();
	fs.writeFileSync(path.join(dir, 'Web.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>');
	const plan = launchPlan(dir, 5055);
	assert.equal(plan.bin, 'dotnet');
	assert.ok(plan.args.includes('--urls'));
	assert.ok(plan.args.includes('http://localhost:5055'));
});

test('la config locale ignorée par git est recopiée dans un worktree, sans écraser', () => {
	const repo = scratch();
	execFileSync('git', ['init', '-q'], { cwd: repo });
	fs.writeFileSync(path.join(repo, '.gitignore'), 'local.settings.json\n.env.local\nnode_modules/\n');
	fs.mkdirSync(path.join(repo, 'Api'));
	fs.writeFileSync(path.join(repo, 'Api', 'local.settings.json'), '{"secret":1}');
	fs.writeFileSync(path.join(repo, '.env.local'), 'A=1');
	fs.mkdirSync(path.join(repo, 'node_modules', 'x'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'node_modules', 'x', '.env.local'), 'NO');
	const wt = scratch();
	fs.mkdirSync(path.join(wt, 'Api'));
	fs.writeFileSync(path.join(wt, '.env.local'), 'MINE');
	const copied = copyLocalConfig(repo, wt);
	assert.deepEqual(copied, ['Api/local.settings.json']);
	assert.equal(fs.readFileSync(path.join(wt, '.env.local'), 'utf8'), 'MINE');
	assert.equal(copyLocalConfig(repo, repo).length, 0);
});

test('syncLocalConfig copies the main checkout’s .env.local into each mission worktree, never overwriting', async () => {
	const { syncLocalConfig } = await import('../src/model/missions.mjs');
	const { execFileSync } = await import('node:child_process');
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'av-sync-'));
	const repo = path.join(base, 'repo');
	const wt = path.join(base, 'wt');
	fs.mkdirSync(repo);
	fs.mkdirSync(wt);
	execFileSync('git', ['init', '-q'], { cwd: repo });
	fs.writeFileSync(path.join(repo, '.gitignore'), '.env.local\n');
	fs.writeFileSync(path.join(repo, '.env.local'), 'BUNDLE_IDENTIFIER=main\n');
	fs.writeFileSync(path.join(wt, '.gitignore'), '.env.local\n');

	const db = {
		missionProjects: () => [{ projectId: 'p', folder: 'app', worktreePath: wt }],
		project: () => ({ id: 'p', name: 'app', repoPath: repo }),
		projectProcedures: () => [],
		membersOf: () => [],
	};
	const mission = { id: 'mi' };
	assert.equal(syncLocalConfig(db, mission).length, 1);
	assert.equal(fs.readFileSync(path.join(wt, '.env.local'), 'utf8'), 'BUNDLE_IDENTIFIER=main\n');

	// A change made in the worktree is kept.
	fs.writeFileSync(path.join(wt, '.env.local'), 'BUNDLE_IDENTIFIER=mine\n');
	assert.equal(syncLocalConfig(db, mission).length, 0);
	assert.equal(fs.readFileSync(path.join(wt, '.env.local'), 'utf8'), 'BUNDLE_IDENTIFIER=mine\n');
	assert.deepEqual(syncLocalConfig(db, null), []);
});
