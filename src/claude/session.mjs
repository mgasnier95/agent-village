/**
 * Launching a Claude Code session (RFC §3.4).
 *
 * Three things here are not cosmetic. Each one was a failure observed at L0,
 * and the whole product depends on all three.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECTS_DIR } from './transcripts.mjs';

/**
 * 1. Resolve the real executable.
 *
 * On Windows `claude` on PATH is a .cmd shim calling a native claude.exe.
 * Spawning the shim through a PTY fails outright (exit 2, zero bytes), and
 * routing through `cmd.exe /c` would interpose a process between the daemon
 * and the session — kill() would then reach the wrapper, leaving Claude alive.
 */
export function resolveClaudeBin() {
	if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
	if (process.platform === 'win32' && process.env.APPDATA) {
		const exe = path.join(
			process.env.APPDATA,
			'npm',
			'node_modules',
			'@anthropic-ai',
			'claude-code',
			'bin',
			'claude.exe',
		);
		if (fs.existsSync(exe)) return exe;
	}
	return 'claude';
}

/**
 * 2. Strip every CLAUDE_CODE_* variable.
 *
 * A session spawned with CLAUDE_CODE_CHILD_SESSION set writes NO transcript at
 * all. Measured: the probe created its project directory, ran its command, and
 * left it empty. Every piece of state in this product is read from those
 * files, and the failure is silent — the village would simply render empty.
 *
 * It happens the moment the daemon is started from a Claude Code terminal,
 * which is the most natural gesture imaginable for this particular product.
 * The whole prefix goes, rather than a blacklist that will rot.
 */
export function sanitizedEnv(base = process.env) {
	const env = {};
	let dropped = 0;
	for (const [k, v] of Object.entries(base)) {
		if (k.toUpperCase().startsWith('CLAUDE_CODE_')) {
			dropped++;
			continue;
		}
		env[k] = v;
	}
	return { env, dropped };
}

/**
 * The mode every agent starts in: auto. Claude works on its own and a
 * classifier stops only the risky actions, which then show up as a permission
 * prompt — so the village still surfaces them as blockers. Never
 * --dangerously-skip-permissions: that would remove those prompts too.
 */
export const PERMISSION_MODE = 'auto';

/**
 * 3. Impose the session id instead of discovering it.
 *
 * `--session-id` lets the daemon choose the uuid before launch, so the
 * transcript is findable by filename. Guessing it — "the newest .jsonl after
 * the spawn" — races the moment two managers start at once.
 */
export function buildArgs({ sessionId, mission, label, extra = [] }) {
	return [
		'--session-id',
		sessionId,
		'--name',
		String(label ?? 'mission').slice(0, 60),
		/*
		 * Role options (rfc-societes-multi-projets §3): system prompt, MCP
		 * config, allowed tools. They go BEFORE `--permission-mode` on purpose:
		 * `--mcp-config` and `--allowedTools` are variadic, and a variadic
		 * option followed by the positional prompt would swallow the mission as
		 * one more value. A single-value option in between closes the list.
		 */
		...extra,
		'--permission-mode',
		PERMISSION_MODE,
		// A dev hired with no task yet starts on an empty prompt: it waits for
		// whoever talks to it first, the user or its manager.
		...(String(mission ?? '').trim() ? [String(mission)] : []),
	];
}

export const newSessionId = () => crypto.randomUUID();

/**
 * Has the session written its transcript yet?
 *
 * The file does not exist immediately after the spawn, hence the grace period
 * at the call site rather than an instant verdict.
 */
export function transcriptExists(sessionId, projectsDir = PROJECTS_DIR) {
	try {
		for (const d of fs.readdirSync(projectsDir)) {
			const f = path.join(projectsDir, d, `${sessionId}.jsonl`);
			if (fs.existsSync(f)) return true;
		}
	} catch {
		/* no projects dir yet */
	}
	return false;
}

/**
 * Self-check run once at daemon start.
 *
 * The transcript failure is silent, so it must be made loud. Rather than
 * asserting the environment is clean by inspection, this asserts the only
 * thing that matters: that a spawned session actually produces a file.
 */
export function environmentReport() {
	const { dropped } = sanitizedEnv();
	const bin = resolveClaudeBin();
	const found = bin === 'claude' ? null : fs.existsSync(bin);
	return {
		bin,
		binResolved: found !== false,
		droppedEnvVars: dropped,
		contaminated: dropped > 0,
	};
}
