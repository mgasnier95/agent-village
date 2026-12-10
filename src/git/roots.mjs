/**
 * Short roots — a first-order constraint, not a detail (RFC §3.7).
 *
 * Measured at L0: `git worktree remove` failed with "Filename too long"
 * because deep node_modules paths, added to a long base, blow past the 260
 * character Win32 limit. Git could no longer delete the tree it had just
 * created, leaving an unremovable ghost workspace.
 *
 * So the workspace root deliberately does NOT live under ~/.agent-village
 * like the rest of the state: `C:\Users\<name>\.agent-village\societies\…`
 * spends 40-60 characters before the repository's first file.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

/** Win32 path limit. Everything below reasons in characters remaining. */
export const MAX_PATH = 260;
/** A repository's own deepest path needs room; node_modules routinely wants this. */
export const RESERVE = 180;

const CANDIDATES =
	process.platform === 'win32'
		? ['C:\\av', path.join(os.homedir(), '.av')]
		: [path.join(os.homedir(), '.av')];

let cached = null;

/** First writable candidate wins; the drive root is tried first for brevity. */
export function resolveShortRoot({ force } = {}) {
	if (force) return force;
	if (cached) return cached;
	for (const dir of CANDIDATES) {
		try {
			fs.mkdirSync(dir, { recursive: true });
			fs.accessSync(dir, fs.constants.W_OK);
			cached = dir;
			return dir;
		} catch {
			/* try the next one */
		}
	}
	throw new Error(
		`aucune racine de workspace accessible en écriture (essayés : ${CANDIDATES.join(', ')})`,
	);
}

export const reposRoot = (root = resolveShortRoot()) => path.join(root, 'repos');
export const worktreesRoot = (root = resolveShortRoot()) => path.join(root, 'w');
export const gcRoot = (root = resolveShortRoot()) => path.join(root, 'gc');
/**
 * Mission directories: `<root>/m/<mission8>/<project>`. Same short root as the
 * worktrees, for the same MAX_PATH reason — and on the same filesystem, so a
 * warm spare is moved into a mission by a rename, not a copy.
 */
export const missionsRoot = (root = resolveShortRoot()) => path.join(root, 'm');

/** True when Windows has long paths enabled, which removes the whole problem. */
export function longPathsEnabled() {
	if (process.platform !== 'win32') return true;
	try {
		const out = execFileSync(
			'reg',
			['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'LongPathsEnabled'],
			{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
		);
		return /0x1\s*$/m.test(out);
	} catch {
		return false;
	}
}

/**
 * Startup guard.
 *
 * The failure this prevents is silent and late: everything works until a
 * deletion, which then cannot complete. Better to refuse to start with an
 * actionable message.
 */
export function checkPathBudget(root = resolveShortRoot()) {
	const sample = path.join(worktreesRoot(root), 'abcd1234', 'abcd1234');
	const remaining = MAX_PATH - sample.length;
	const ok = remaining >= RESERVE || longPathsEnabled();
	return {
		ok,
		root,
		sampleLength: sample.length,
		remaining,
		longPaths: longPathsEnabled(),
		message: ok
			? null
			: `Racine de workspace trop longue : « ${root} » laisse ${remaining} caractères ` +
				`sous la limite Windows de ${MAX_PATH}, il en faut ~${RESERVE}. ` +
				`Active les chemins longs (LongPathsEnabled) ou choisis une racine plus courte.`,
	};
}
