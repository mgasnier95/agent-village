/**
 * Opening a workspace by hand.
 *
 * An agent works in its own worktree, which is a real directory with a real
 * checkout in it — so editing that project yourself is not a special mode, it
 * is just opening the folder. What was missing was any way to find it: the
 * path was in the daemon's database and nowhere on screen.
 *
 * THE CLIENT NEVER SENDS A PATH. The browser asks for "this manager" or "this
 * society" and the daemon looks the directory up itself. A page that could
 * name any path would be a page that can make the daemon open anything.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

/**
 * The editors a workspace can be opened in, and how to find each one.
 *
 * The command line tool first (`code`, `rider`), then, on macOS, the app
 * itself: VS Code's `code` is not on PATH until you ask it to be, and its
 * absence used to hide the button on a machine that had VS Code all along.
 */
const EDITORS = [
	{ id: 'vscode', name: 'VS Code', command: 'code', macApp: 'Visual Studio Code' },
	{ id: 'rider', name: 'Rider', command: 'rider', macApp: 'Rider' },
];

/** Where a macOS app is installed, if it is. */
function macAppPath(app) {
	if (process.platform !== 'darwin') return null;
	for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
		const full = path.join(dir, `${app}.app`);
		if (fs.existsSync(full)) return full;
	}
	return null;
}

let editorsCache;

/** The editors on this machine, resolved once: `{ id, name }` each. */
export function findEditors() {
	if (editorsCache) return editorsCache.map(({ id, name }) => ({ id, name }));
	editorsCache = [];
	for (const e of EDITORS) {
		if (onPath(e.command)) editorsCache.push({ ...e, launch: (dir) => [e.command, [dir]] });
		else if (macAppPath(e.macApp)) editorsCache.push({ ...e, launch: (dir) => ['open', ['-a', e.macApp, dir]] });
	}
	return editorsCache.map(({ id, name }) => ({ id, name }));
}

/** Kept for older callers: the first editor found, if any. */
export function findEditor() {
	return findEditors()[0]?.id ?? null;
}

/** Is this command runnable here? Cached: the answer cannot change usefully. */
const pathCache = new Map();

export function onPath(command) {
	if (pathCache.has(command)) return pathCache.get(command);
	const [bin, args] =
		process.platform === 'win32' ? ['where', [command]] : ['which', [command]];
	let found = false;
	try {
		found = Boolean(
			execFileSync(bin, args, {
				encoding: 'utf8',
				windowsHide: true,
				stdio: ['ignore', 'pipe', 'ignore'],
			}).trim(),
		);
	} catch {
		found = false;
	}
	pathCache.set(command, found);
	return found;
}

/**
 * Open a directory: in the file manager, or in an editor (`vscode`, `rider`).
 *
 * Detached and unref'd — the point is to hand the folder to another program,
 * not to acquire a child the daemon then has to look after.
 */
export function openFolder(dir, { mode = 'files' } = {}) {
	if (!dir) return { ok: false, error: 'aucun dossier' };
	try {
		if (!fs.statSync(dir).isDirectory()) return { ok: false, error: 'ce n’est pas un dossier' };
	} catch {
		return { ok: false, error: 'dossier introuvable — il a peut-être été supprimé' };
	}

	const win = process.platform === 'win32';
	let bin;
	let args;
	if (mode === 'files') {
		[bin, args] = win
			? ['explorer.exe', [dir]]
			: process.platform === 'darwin'
				? ['open', [dir]]
				: ['xdg-open', [dir]];
	} else {
		// `editor` is the older name for the default editor.
		findEditors();
		const editor = mode === 'editor' ? editorsCache[0] : editorsCache.find((e) => e.id === mode);
		if (!editor) {
			const name = EDITORS.find((e) => e.id === mode)?.name ?? 'l’éditeur';
			return { ok: false, error: `${name} introuvable sur cette machine` };
		}
		// A command line shim is a .cmd on Windows, which spawn cannot launch.
		[bin, args] = win ? ['cmd.exe', ['/c', editor.command, dir]] : editor.launch(dir);
	}

	try {
		spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
	} catch (e) {
		return { ok: false, error: String(e?.message ?? e) };
	}
	// `explorer.exe` exits 1 even when it worked, so the exit code is not read:
	// the spawn succeeding is the whole signal available here.
	return { ok: true, dir, mode };
}
