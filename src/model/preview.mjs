/**
 * Running the project itself, so you can look at what an agent built.
 *
 * A diff tells you what changed; it does not tell you whether the page still
 * works. This starts the repository's own dev server inside a manager's
 * worktree and hands back the URL it announces.
 *
 * THE PORT IS THE WHOLE PROBLEM. The point of the village is several managers
 * working on one repository at once, and every one of them would run the same
 * `npm run dev` on the same default port: the second one either dies or
 * silently lands somewhere else. So a free port is claimed first and passed in
 * `PORT` — and then the announced URL is read out of the output anyway,
 * because the server is the authority on where it actually listens, not us.
 *
 * Nothing here is persisted. A preview is a process, and processes do not
 * survive a daemon restart — pretending otherwise in the database would
 * resurrect a URL that answers nothing.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

/** Lines of output kept per preview: enough to explain a failure, not a log file. */
const KEEP_LINES = 80;
/**
 * How long to keep waiting before saying out loud that nothing is listening.
 * Cold Vite/Next starts on Windows routinely pass 15s.
 */
const ANNOUNCE_MS = 30_000;
/** How often to knock on the port, for servers that announce nothing. */
const PROBE_MS = 1_500;

/**
 * The states where a process is still ours to stop.
 *
 * `headless` belongs here and forgetting it was a leak: a project whose `dev`
 * script serves nothing looked "not running" to a second start, which spawned
 * another one beside it while the first kept going — and the first was no
 * longer reachable to be killed. A process you cannot see is a process you
 * cannot stop.
 */
const LIVE = new Set(['starting', 'running', 'headless']);

/**
 * Which script starts this project, in the order a human would try them.
 *
 * `dev` first because that is the one meant to be looked at; `start` next
 * because plain Node projects use it; `serve` and `preview` last as the build
 * output servers. No guessing beyond the list: a project with none of them
 * gets a refusal naming what it does have, which is far more useful than a
 * command invented on its behalf.
 */
export function detectDev(dir) {
	let pkg;
	try {
		pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
	} catch {
		return { ok: false, error: 'aucun package.json ici — rien à lancer' };
	}
	const scripts = pkg?.scripts ?? {};
	const script = ['dev', 'start', 'serve', 'preview'].find((n) => scripts[n]);
	if (!script) {
		const known = Object.keys(scripts).slice(0, 8).join(', ');
		return {
			ok: false,
			error: known
				? `aucun script dev/start/serve/preview — ce projet a : ${known}`
				: 'ce package.json ne déclare aucun script',
		};
	}
	return { ok: true, script, manager: packageManager(dir), line: scripts[script] };
}

/**
 * Which dev servers must be told the port on the command line.
 *
 * `PORT` is a convention, not a contract, and the most common dev server on
 * this machine ignores it outright: `ng serve` goes to 4200 whatever the
 * environment says. Two Angular projects in the village then fight over one
 * port — exactly the collision the free-port allocation exists to prevent —
 * and the loser dies with `Port 4200 is already in use`, after asking an
 * interactive question nobody can answer.
 *
 * So the port is also passed as `--port`, but only to commands known to accept
 * it. Appending an unknown flag to an arbitrary script is how you break the
 * scripts that were working.
 */
const PORT_FLAG = [
	/\bng\b[^|&]*\bserve\b/,
	/\bionic\b[^|&]*\bserve\b/,
	/\bvite\b/,
	/\bnext\s+dev\b/,
	/\bnuxt(?:i)?\b[^|&]*\bdev\b/,
	/\bastro\s+dev\b/,
	/\bwebpack(?:-dev-server)?\s+serve\b/,
	// Expo ignores PORT, then asks "Use port 8082 instead?" in a mode where
	// nobody can answer, and gives up: the Metro of the main checkout already
	// holds 8081.
	/\bexpo\s+start\b/,
];

export function wantsPortFlag(commandLine) {
	return PORT_FLAG.some((re) => re.test(String(commandLine ?? '')));
}

/**
 * The argument vector for the package manager.
 *
 * ONLY NPM EATS THE `--`. pnpm and yarn forward it to the script as a literal
 * argument, and the result was found in real use rather than reasoned about:
 * `next dev --turbopack -- --port 62040` made Next read `--port` as the name of
 * the project directory and die with "no such directory: …\--port".
 */
export function runArgs({ manager, script, line, port }) {
	const args = ['run', script];
	if (!wantsPortFlag(line)) return args;
	if (manager === 'npm') args.push('--');
	args.push('--port', String(port));
	return args;
}

/** Folders never searched for a .NET project: build output and dependencies. */
const SKIP_DIRS = new Set(['bin', 'obj', 'node_modules', '.git', 'coveragereport', 'docker']);

function csprojs(dir, depth = 3) {
	const found = [];
	const walk = (d, n) => {
		let entries;
		try {
			entries = fs.readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (e.isDirectory()) {
				if (n > 0 && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(d, e.name), n - 1);
			} else if (e.name.endsWith('.csproj')) {
				found.push(path.join(d, e.name));
			}
		}
	};
	walk(dir, depth);
	return found;
}

/**
 * A .NET project that serves HTTP: an Azure Functions app (a `host.json`
 * beside the .csproj) or an ASP.NET one (the Web SDK). Test projects and
 * libraries are skipped: they serve nothing.
 */
export function detectDotnet(dir) {
	const candidates = csprojs(dir).filter((f) => !/test/i.test(path.basename(f)));
	for (const file of candidates) {
		const home = path.dirname(file);
		const text = fs.readFileSync(file, 'utf8');
		if (fs.existsSync(path.join(home, 'host.json')) || /AzureFunctionsVersion/.test(text)) {
			return { ok: true, kind: 'functions', cwd: home, project: file };
		}
		if (/Sdk="Microsoft\.NET\.Sdk\.Web"/.test(text)) {
			return { ok: true, kind: 'aspnet', cwd: home, project: file };
		}
	}
	return { ok: false, error: candidates.length ? 'aucun projet .NET web ou Azure Functions ici' : null };
}

/**
 * How to start this project, on which port: the process to spawn, where, and
 * the line shown to the user. Node first, then .NET.
 */
export function launchPlan(dir, port) {
	const node = detectDev(dir);
	if (node.ok) {
		return {
			ok: true,
			bin: node.manager,
			args: runArgs({ manager: node.manager, script: node.script, line: node.line, port }),
			portForced: wantsPortFlag(node.line),
			cwd: dir,
			command: `${node.manager} run ${node.script}`,
		};
	}
	const net = detectDotnet(dir);
	if (net.ok && net.kind === 'functions') {
		// Azure Functions Core Tools: `dotnet run` would start the worker with
		// no host in front of it, and nothing would answer HTTP.
		return { ok: true, bin: 'func', args: ['start', '--port', String(port)], portForced: true, cwd: net.cwd, command: 'func start' };
	}
	if (net.ok) {
		return {
			ok: true,
			bin: 'dotnet',
			args: ['run', '--project', net.project, '--urls', `http://localhost:${port}`],
			portForced: true,
			cwd: net.cwd,
			command: `dotnet run --project ${path.basename(net.project)}`,
		};
	}
	if (net.error) return { ok: false, error: net.error };
	return node;
}

/**
 * Local config files git ignores, copied from the main checkout into a
 * worktree that lacks them.
 *
 * A worktree is a fresh checkout: `local.settings.json`, `.env.local` and the
 * like are not in it, and a project that needs them fails on start with an
 * error that says nothing about why. They are the user's own files on the
 * user's own machine; the copy never overwrites one that is already there.
 */
const LOCAL_CONFIG = /^(\.env(\..+)?|local\.settings\.json|appsettings\.[^/]*local[^/]*\.json)$/i;

export function copyLocalConfig(fromRepo, toDir) {
	if (!fromRepo || !toDir || path.resolve(fromRepo) === path.resolve(toDir)) return [];
	let out;
	try {
		out = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], {
			cwd: fromRepo,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			maxBuffer: 16 * 1024 * 1024,
		});
	} catch {
		return [];
	}
	const copied = [];
	for (const rel of out.split(/\r?\n/)) {
		if (!rel || rel.endsWith('/') || !LOCAL_CONFIG.test(path.basename(rel))) continue;
		if (rel.split('/').some((part) => SKIP_DIRS.has(part))) continue;
		const dest = path.join(toDir, rel);
		if (fs.existsSync(dest) || !fs.existsSync(path.dirname(dest))) continue;
		try {
			fs.copyFileSync(path.join(fromRepo, rel), dest);
			copied.push(rel);
		} catch {
			/* unreadable: the start will say what is missing */
		}
	}
	return copied;
}

function packageManager(dir) {
	const has = (f) => fs.existsSync(path.join(dir, f));
	if (has('pnpm-lock.yaml')) return 'pnpm';
	if (has('yarn.lock')) return 'yarn';
	return 'npm';
}

/**
 * A port nobody holds right now.
 *
 * Bound without a host, so the port is claimed on BOTH stacks: reserving only
 * `127.0.0.1` can hand out a number that an IPv6-only server already holds,
 * and the collision would look like the dev server failing for no reason.
 */
export function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.on('error', reject);
		srv.listen(0, () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
	});
}

function knock(port, host) {
	return new Promise((resolve) => {
		const sock = net.connect({ port, host });
		const done = (v) => {
			sock.destroy();
			resolve(v);
		};
		sock.setTimeout(700, () => done(false));
		sock.on('connect', () => done(true));
		sock.on('error', () => done(false));
	});
}

/**
 * Is anything listening there?
 *
 * BOTH STACKS, and that is not belt-and-braces. `ng serve` binds `localhost`,
 * which on Windows means `::1` and NOT `127.0.0.1`: knocking only on IPv4
 * reports a perfectly healthy Angular dev server as dead. This is the same
 * mistake that produced a green screen opening onto "ce site est inaccessible"
 * — one half of it here, the other half in `findUrl`.
 */
export async function portTaken(port) {
	return (await knock(port, '127.0.0.1')) || (await knock(port, '::1'));
}

const ANSI = /\x1B\[[0-?]*[ -/]*[@-~]/g;

/**
 * The first local URL a dev server prints.
 *
 * Every framework announces itself differently — `Local:   http://localhost:5173/`,
 * `- Local: http://localhost:3000`, `➜  Local:` — but they all print a URL, so
 * the URL is what is matched rather than any one of their layouts.
 *
 * THE HOST IS KEPT AS ANNOUNCED. Rewriting `localhost` to `127.0.0.1` looks
 * harmless and is not: `ng serve` binds `localhost`, which on Windows is `::1`
 * and nothing else, so the tidied-up link led to a port where that server was
 * never listening — a green screen opening onto "ce site est inaccessible".
 * Only the addresses a browser genuinely cannot follow are replaced.
 */
export function findUrl(text) {
	const m =
		/https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)(\/[^\s"'<>)]*)?/i.exec(
			String(text).replace(ANSI, ''),
		);
	if (!m) return null;
	const host = /^(0\.0\.0\.0|\[::\])$/i.test(m[1]) ? 'localhost' : m[1].toLowerCase();
	return `http://${host === '[::1]' ? 'localhost' : host}:${m[2]}${m[3] ?? '/'}`;
}

/**
 * A tree kill can miss the very child it was aimed at.
 *
 * `taskkill /T` walks the descendants that exist AT THAT INSTANT. Stopping a
 * preview a second after starting it catches `cmd.exe` and `npm` mid-spawn, so
 * the server npm was in the act of launching is born just after the sweep and
 * survives it — holding the port, and holding files inside the worktree, which
 * is precisely what makes a later `dismiss` fail with an unexplainable
 * permission error.
 *
 * So the port is swept too, a moment later: whoever is listening on the port we
 * handed out, if it is a node process, is the server we failed to kill.
 * Restricted to node and to our own port, because killing by port is otherwise
 * a fine way to shoot down something entirely unrelated.
 */
function killPortHolder(port) {
	if (process.platform !== 'win32' || !port) return;
	let out;
	try {
		out = execFileSync('netstat', ['-ano', '-p', 'tcp'], {
			encoding: 'utf8',
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
	} catch {
		return;
	}
	for (const line of out.split(/\r?\n/)) {
		const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/.exec(line);
		if (!m || Number(m[1]) !== port) continue;
		const pid = Number(m[2]);
		if (pid > 4 && isNode(pid)) killTree(pid);
	}
}

/** A pid alone is not proof: numbers get reused. */
function isNode(pid) {
	try {
		const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
			encoding: 'utf8',
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
		return /node\.exe/i.test(out);
	} catch {
		return false;
	}
}

function killTree(pid) {
	if (!pid || pid <= 0) return;
	try {
		if (process.platform === 'win32') {
			// /T because the npm shim is a cmd.exe with node underneath it.
			execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
				windowsHide: true,
				stdio: 'ignore',
			});
		} else {
			process.kill(-pid, 'SIGKILL');
		}
	} catch {
		/* already gone */
	}
}

/**
 * The set of running previews, keyed by whatever the caller calls them.
 *
 * The key is a manager id or `soc:<id>`: this module does not know what a
 * manager is, only that one target runs at most one server.
 */
export function createPreviews({
	log = () => {},
	onChange = () => {},
	announceMs = ANNOUNCE_MS,
	probeMs = PROBE_MS,
} = {}) {
	/** @type {Map<string, any>} */
	const running = new Map();

	const publish = (rec) => {
		try {
			onChange(slim(rec));
		} catch {
			/* a listener must never break a process */
		}
	};

	async function start({ id, dir, label = '', repoPath = null }) {
		if (!id) return { ok: false, error: 'cible inconnue' };
		if (!dir || !fs.existsSync(dir)) return { ok: false, error: 'dossier introuvable' };

		const live = running.get(id);
		if (live && LIVE.has(live.state)) {
			// Already up: clicking twice opens the same thing rather than starting
			// a second server on a second port.
			return { ok: true, preview: slim(live), already: true };
		}

		// A worktree lacks the git-ignored local config of its repository.
		const copied = copyLocalConfig(repoPath, dir);
		if (copied.length) log(`aperçu ${label || id} : config locale recopiée (${copied.join(', ')})`);

		const port = await freePort();
		const plan = launchPlan(dir, port);
		if (!plan.ok) return plan;
		const command = plan.command;

		/*
		 * `npm`/`pnpm`/`yarn` are .cmd shims on Windows, which execFile cannot
		 * launch. `shell: true` would work but concatenates arguments unescaped —
		 * the pattern refused everywhere else in this codebase. `cmd.exe /c` keeps
		 * the arguments a vector.
		 */
		const win = process.platform === 'win32';
		const [bin, argv] = win ? ['cmd.exe', ['/c', plan.bin, ...plan.args]] : [plan.bin, plan.args];

		let child;
		try {
			child = spawn(bin, argv, {
				cwd: plan.cwd,
				windowsHide: true,
				stdio: ['ignore', 'pipe', 'pipe'],
				// A process group on POSIX, so the whole tree can be killed at once.
				detached: !win,
				env: {
					...process.env,
					PORT: String(port),
					// Vite, CRA and Next all open a tab of their own by default. The
					// daemon opening browser windows behind the user's back is exactly
					// the kind of thing nobody asked for.
					BROWSER: 'none',
					// Output is parsed for a URL; colour codes only get in the way.
					NO_COLOR: '1',
					FORCE_COLOR: '0',
				},
			});
		} catch (e) {
			return { ok: false, error: String(e?.message ?? e) };
		}

		const rec = {
			id,
			label,
			dir,
			command,
			port,
			url: null,
			guessed: false,
			state: 'starting',
			startedAt: Date.now(),
			exitCode: null,
			output: [],
			child,
			timer: null,
			probe: null,
			/** An announced URL, believed only once something answers on it. */
			candidate: null,
			candidatePort: null,
			/**
			 * The port was given on the command line, so the server listens
			 * there. Any other local URL in its output is something it talks TO
			 * (a storage emulator, a database), not where it can be seen.
			 */
			portForced: Boolean(plan.portForced),
		};
		running.set(id, rec);
		log(`aperçu ${label || id} : ${command} (port ${port})`);
		publish(rec);

		const read = (chunk) => {
			const text = String(chunk).replace(ANSI, '');
			for (const line of text.split(/\r?\n/)) {
				if (line.trim()) rec.output.push(line.trimEnd());
			}
			if (rec.output.length > KEEP_LINES) rec.output.splice(0, rec.output.length - KEEP_LINES);

			/*
			 * An announcement outranks a probe, even a late one: a server that
			 * ignores the port we handed it — `ng serve` used to — is telling us
			 * where it really went. But it is a CANDIDATE, not the answer. The
			 * confirmation is the same for every source: something has to accept a
			 * connection there.
			 */
			if (!rec.url || rec.guessed) {
				let url = findUrl(text);
				if (url && rec.portForced) {
					// Ours, at its root: Azure Functions announces each function's
					// route, and the first one is no page to land on.
					url = Number(/:(\d+)/.exec(url)?.[1]) === rec.port ? url.replace(/^(https?:\/\/[^/]+).*$/, '$1/') : null;
				}
				if (url && url === rec.url && rec.guessed) {
					// It says what we had already connected to: deduction confirmed,
					// and it stops being labelled a deduction.
					rec.guessed = false;
					publish(rec);
				} else if (url && url !== rec.candidate) {
					rec.candidate = url;
					rec.candidatePort = Number(/:(\d+)/.exec(url)?.[1] ?? rec.port);
				}
			}
		};
		child.stdout?.on('data', read);
		child.stderr?.on('data', read);

		/*
		 * NOTHING GOES GREEN WITHOUT A CONNECTION.
		 *
		 * This is the whole guard, and it was learned the hard way: a URL was
		 * announced, taken at face value, and handed to the user — who clicked it
		 * and got "ce site est inaccessible". An announcement is a claim about the
		 * future; a successful connect is a fact. So whichever port is the current
		 * best guess — the one a server announced, or the one we handed it — is
		 * knocked on until something answers, and only then is there a link.
		 *
		 * It also covers the servers that announce nothing at all: a bare
		 * `node server.js` is found by the same knock, and its URL is marked
		 * `guessed` because we inferred rather than read it.
		 */
		rec.probe = setInterval(async () => {
			if (!rec.child) return;
			// Confirmed, and nothing better claimed since: leave it alone.
			const chasing = rec.candidate && rec.candidate !== rec.url;
			if (rec.url && !chasing) return;

			/*
			 * The announced port first, ours second — never only the announced one.
			 * Output is not all about the server: a script that mentions a proxy
			 * target or a docs link would otherwise pin us to a port that has
			 * nothing to do with it, and the real server would never be found.
			 */
			const targets = [];
			if (rec.candidatePort) {
				targets.push({ port: rec.candidatePort, url: rec.candidate, guessed: false });
			}
			if (!rec.url) {
				// `localhost`, not `127.0.0.1`: a silent server may well be listening
				// on IPv6 only, and the browser resolves both.
				targets.push({ port: rec.port, url: `http://localhost:${rec.port}/`, guessed: true });
			}

			for (const t of targets) {
				if (!(await portTaken(t.port))) continue;
				if (rec.url === t.url && rec.guessed === t.guessed) return;
				rec.url = t.url;
				rec.guessed = t.guessed;
				rec.state = 'running';
				log(`aperçu ${label || id} : ${rec.url}${rec.guessed ? ' (déduit du port)' : ''}`);
				publish(rec);
				return;
			}
		}, probeMs);
		rec.probe.unref?.();

		/*
		 * AND WHEN NOTHING EVER ANSWERS, SAY SO.
		 *
		 * Not every `npm run dev` is a web server: plenty of projects start a
		 * CLI, a watcher, a build. Inventing `http://127.0.0.1:<port>` for one of
		 * those hands the user a green link to a connection refused — which reads
		 * as a broken app rather than as a project that was never a website. The
		 * process is running; nothing answers; that is a state of its own, and
		 * the probe above keeps going in case it is merely a very slow start.
		 */
		rec.timer = setTimeout(() => {
			if (rec.state !== 'starting') return;
			rec.state = 'headless';
			publish(rec);
		}, announceMs);
		rec.timer.unref?.();

		child.on('exit', (code) => {
			forget(rec);
			rec.child = null;
			rec.exitCode = code;
			rec.url = null;
			// Asked for: `stop` already said so, and it is not a failure.
			if (rec.state === 'stopped') return publish(rec);
			/*
			 * Dying before it ever served anything is a failure worth showing —
			 * unless it left of its own accord with a zero, which is what a `dev`
			 * script that is really a one-shot task does when it finishes.
			 */
			rec.state = rec.state === 'running' || code === 0 ? 'stopped' : 'failed';
			publish(rec);
		});
		child.on('error', (e) => {
			forget(rec);
			rec.output.push(String(e?.message ?? e));
			rec.state = 'failed';
			rec.child = null;
			publish(rec);
		});

		return { ok: true, preview: slim(rec) };
	}

	function stop(id) {
		const rec = running.get(id);
		if (!rec) return { ok: true, stopped: false };
		forget(rec);
		if (rec.child?.pid) killTree(rec.child.pid);
		rec.child = null;
		rec.url = null;
		rec.state = 'stopped';

		/*
		 * Deferred, and deliberately: the survivor of a mid-spawn kill is not
		 * listening yet at the instant we sweep. A second later it is, and it
		 * can be found. Unref'd so a daemon shutting down is not held up by it —
		 * `killAll` does the same sweep synchronously for that case.
		 */
		const late = setTimeout(() => killPortHolder(rec.port), 1_200);
		late.unref?.();

		publish(rec);
		return { ok: true, stopped: true };
	}

	return {
		start,
		stop,
		status: (id) => {
			const rec = running.get(id);
			return rec ? { ...slim(rec), output: rec.output.slice(-KEEP_LINES) } : null;
		},
		all: () => [...running.values()].map(slim),
		isLive: (id) => LIVE.has(running.get(id)?.state),
		/** Every preview dies with the daemon: none of them outlives their reason. */
		killAll() {
			for (const rec of running.values()) {
				forget(rec);
				if (rec.child?.pid) killTree(rec.child.pid);
				// Synchronous here: the process is on its way out and a deferred
				// sweep would simply never run.
				killPortHolder(rec.port);
				rec.child = null;
			}
			running.clear();
		},
	};
}

/** Both clocks, in one place: forgetting one of them is how a test hangs. */
function forget(rec) {
	clearTimeout(rec.timer);
	clearInterval(rec.probe);
	rec.timer = null;
	rec.probe = null;
}

/** What leaves this module: no child handle, no timer. */
function slim(rec) {
	return {
		id: rec.id,
		label: rec.label,
		dir: rec.dir,
		command: rec.command,
		port: rec.port,
		url: rec.url,
		guessed: rec.guessed,
		state: rec.state,
		startedAt: rec.startedAt,
		exitCode: rec.exitCode,
		output: rec.output.slice(-12),
	};
}
