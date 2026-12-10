/**
 * Workspaces — one git worktree per manager, so two managers on the same
 * repository cannot write to the same file (RFC §3.7).
 *
 * Two measured facts shape everything here.
 *
 * Paths must stay short. `git worktree remove` failed at L0 with "Filename
 * too long": deep node_modules paths added to a long base blow past the Win32
 * 260-character limit, and git can no longer delete the tree it just created.
 * So the mission never enters the path — it goes in the branch name, which has
 * no such limit — and the layout is `<root>/w/<society8>/<manager8>`.
 *
 * Deletion is slow and can fail. Traversing node_modules took over five
 * minutes, and both `git worktree remove` and the usual `robocopy /MIR` trick
 * failed outright. Removal is therefore queued, never synchronous, and always
 * prunes before erasing so the user's repository stays coherent even when the
 * disk does not cooperate.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { git } from './repo.mjs';
import { worktreesRoot, gcRoot } from './roots.mjs';

/**
 * Branch name from a mission.
 *
 * The mission is user text landing next to a command line, so it is reduced to
 * a conservative character set rather than escaped. git refuses names with
 * `..`, a trailing `.lock`, control characters and a few more; slugging past
 * all of them is simpler than enumerating them.
 */
export function branchNameFor(mission, { rand = () => crypto.randomBytes(3).toString('hex') } = {}) {
	const slug = String(mission ?? '')
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '') // strip accents
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.replace(/-{2,}/g, '-')
		.slice(0, 32)
		.replace(/^-+|-+$/g, '');
	return `village/${slug || 'mission'}-${rand()}`;
}

/** `<root>/w/<society8>/<manager8>` — eight characters each, no mission text. */
export function worktreePathFor(societyId, managerId, root) {
	return path.join(worktreesRoot(root), String(societyId).slice(0, 8), String(managerId).slice(0, 8));
}

/**
 * Create a worktree on a new branch.
 *
 * `dest` and `branch` are optional overrides for missions: every project of a
 * mission gets its worktree inside the mission directory, on the SAME branch
 * name, so "the mission's branch" means one thing across repositories.
 */
export async function createWorktree({
	repoPath,
	societyId,
	managerId,
	mission,
	base,
	root,
	dest: destOverride,
	branch: branchOverride,
}) {
	const dest = destOverride ?? worktreePathFor(societyId, managerId, root);
	if (fs.existsSync(dest)) return { ok: false, error: `workspace déjà présent : ${dest}` };

	const branch = branchOverride ?? branchNameFor(mission);
	const baseRef = base || 'HEAD';
	fs.mkdirSync(path.dirname(dest), { recursive: true });

	const r = await git(['worktree', 'add', '-b', branch, '--', dest, baseRef], {
		cwd: repoPath,
		timeout: 180_000,
	});
	if (!r.ok) {
		return { ok: false, error: (r.stderr || r.error || 'échec').split('\n').pop().slice(0, 200) };
	}
	return { ok: true, worktreePath: dest, branch, base: baseRef };
}

/**
 * Move a worktree, keeping git's bookkeeping right.
 *
 * This is how a warm spare joins a mission: `git worktree move` is a rename
 * plus an update of the repository's admin files, so the dependencies that
 * took 37 seconds to install come along for free.
 */
export async function moveWorktree({ repoPath, from, to }) {
	if (fs.existsSync(to)) return { ok: false, error: `destination déjà présente : ${to}` };
	fs.mkdirSync(path.dirname(to), { recursive: true });
	const r = await git(['worktree', 'move', '--', from, to], { cwd: repoPath, timeout: 60_000 });
	if (!r.ok) {
		return { ok: false, error: (r.stderr || r.error || 'échec').split('\n').pop().slice(0, 200) };
	}
	return { ok: true, worktreePath: to };
}

/** Uncommitted changes, tracked or not. */
export async function isDirty(worktreePath) {
	const r = await git(['status', '--porcelain'], { cwd: worktreePath });
	if (!r.ok) return { ok: false, error: r.stderr || r.error };
	const lines = r.stdout ? r.stdout.split('\n').filter(Boolean) : [];
	return { ok: true, dirty: lines.length > 0, count: lines.length, files: lines.slice(0, 20) };
}

/** Has every commit on `branch` already landed on `base`? */
export async function isMerged({ repoPath, branch, base }) {
	const r = await git(['rev-list', '--count', `${base}..${branch}`], { cwd: repoPath });
	if (!r.ok) return { ok: false, error: r.stderr || r.error };
	return { ok: true, merged: r.stdout === '0', ahead: Number(r.stdout || 0) };
}

/**
 * What the manager did.
 *
 * Three dots, not two, for the committed part: we want the manager's own work,
 * not whatever the base branch moved on to in the meantime.
 *
 * BUT COMMITTED IS NOT ALL OF IT. `base...HEAD` only sees what has been
 * committed, and a manager still working has usually committed nothing — so
 * the panel confidently reported "aucun fichier modifié" about a workspace
 * that had just been edited. Asking "what did this agent do" during the
 * mission is the normal case, not the exception, so the working tree is part
 * of the answer: `diff --stat HEAD` covers staged and unstaged alike, and
 * untracked files are listed separately because no diff will ever show them.
 */
export async function summarise({ worktreePath, base }) {
	const [stat, names, log, working, untracked] = await Promise.all([
		git(['diff', '--stat', `${base}...HEAD`], { cwd: worktreePath }),
		git(['diff', '--name-only', `${base}...HEAD`], { cwd: worktreePath }),
		git(['log', '--oneline', `${base}..HEAD`], { cwd: worktreePath }),
		git(['diff', '--stat', 'HEAD'], { cwd: worktreePath }),
		git(['ls-files', '--others', '--exclude-standard'], { cwd: worktreePath }),
	]);
	const dirty = await isDirty(worktreePath);
	return {
		ok: true,
		stat: stat.ok ? stat.stdout : '',
		files: names.ok && names.stdout ? names.stdout.split('\n').filter(Boolean) : [],
		commits: log.ok && log.stdout ? log.stdout.split('\n').filter(Boolean) : [],
		workingStat: working.ok ? working.stdout : '',
		untracked: untracked.ok && untracked.stdout ? untracked.stdout.split('\n').filter(Boolean) : [],
		dirty: dirty.ok ? dirty.dirty : false,
		dirtyCount: dirty.ok ? dirty.count : 0,
	};
}

/** Git's empty tree: the "before" of a branch's very first commit. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Which slice of the branch a diff shows, as git refs.
 *
 * - `all`: everything since the branch left its base, in-flight work included.
 * - `committed`: only what is committed on the branch.
 * - `uncommitted`: only what is not committed yet.
 * - `commit:<sha>`: that one commit.
 *
 * The base side is the MERGE BASE, not the base branch's tip: comparing to
 * `main` directly would show, reversed, everything main gained since.
 * `to: null` means the working tree; `untracked` says whether new files count.
 * Null when the range does not apply here (a commit of another project).
 */
export async function resolveRange({ worktreePath, base, range = 'all' }) {
	if (typeof range === 'string' && range.startsWith('commit:')) {
		const sha = range.slice(7);
		if (!/^[0-9a-f]{7,40}$/i.test(sha)) return null;
		const ok = await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { cwd: worktreePath });
		if (!ok.ok || !ok.stdout.trim()) return null;
		const parent = await git(['rev-parse', '--verify', '--quiet', `${sha}^`], { cwd: worktreePath });
		return { from: parent.ok && parent.stdout.trim() ? parent.stdout.trim() : EMPTY_TREE, to: sha, untracked: false };
	}
	const mb = await git(['merge-base', base, 'HEAD'], { cwd: worktreePath });
	const from = mb.ok && mb.stdout.trim() ? mb.stdout.trim() : base;
	if (range === 'committed') return { from, to: 'HEAD', untracked: false };
	if (range === 'uncommitted') return { from: 'HEAD', to: null, untracked: true };
	return { from, to: null, untracked: true };
}

/** The branch's own commits, newest first. */
export async function branchCommits({ worktreePath, base }) {
	const r = await git(['log', '--format=%H%x09%h%x09%cI%x09%s', `${base}..HEAD`], { cwd: worktreePath });
	if (!r.ok) return [];
	return (r.stdout || '').split('\n').filter(Boolean).map((line) => {
		const [sha, short, date, ...subject] = line.split('\t');
		return { sha, short, date, subject: subject.join('\t') };
	});
}

/**
 * Every file this manager touched, committed or not, as a flat list.
 *
 * `<base>` with two dots and no second ref compares the base commit to the
 * WORKING TREE, so committed and in-flight work arrive together — which is the
 * only view that makes sense while a mission is running. Untracked files are
 * fetched separately: no diff will ever mention them.
 */
export async function changedFiles({ worktreePath, base, range = 'all' }) {
	const rr = await resolveRange({ worktreePath, base, range });
	if (!rr) return { ok: true, base, files: [] };
	const refs = rr.to ? [rr.from, rr.to] : [rr.from];
	const none = { ok: true, stdout: '' };
	const [numstat, nameStatus, untracked] = await Promise.all([
		git(['diff', '--numstat', ...refs], { cwd: worktreePath }),
		git(['diff', '--name-status', ...refs], { cwd: worktreePath }),
		rr.untracked ? git(['ls-files', '--others', '--exclude-standard'], { cwd: worktreePath }) : none,
	]);
	if (!numstat.ok && !untracked.ok) {
		return { ok: false, error: (numstat.stderr || 'diff impossible').slice(0, 200) };
	}

	/** path → status letter, from --name-status. */
	const status = new Map();
	for (const line of (nameStatus.stdout || '').split('\n').filter(Boolean)) {
		const [letter, ...rest] = line.split('\t');
		if (rest.length) status.set(rest[rest.length - 1], letter[0]);
	}

	const files = [];
	for (const line of (numstat.stdout || '').split('\n').filter(Boolean)) {
		const [add, del, file] = line.split('\t');
		if (!file) continue;
		files.push({
			path: file,
			status: status.get(file) ?? 'M',
			// git writes "-" for binary files rather than a count.
			insertions: add === '-' ? null : Number(add),
			deletions: del === '-' ? null : Number(del),
			binary: add === '-',
		});
	}

	for (const file of (untracked.stdout || '').split('\n').filter(Boolean)) {
		files.push({ path: file, status: 'U', insertions: null, deletions: null, binary: false });
	}

	files.sort((a, b) => a.path.localeCompare(b.path));
	return { ok: true, base, files };
}

/** Beyond this, the tree stops being a tree and becomes a payload problem. */
const MAX_TREE_FILES = 20_000;

/**
 * The whole project, with the changed files marked.
 *
 * Listing comes from git rather than from the filesystem, which is what keeps
 * `node_modules` out: `ls-files` knows only tracked files, and
 * `--others --exclude-standard` adds the untracked ones that .gitignore does
 * not cover. Walking the directory instead would return a hundred thousand
 * dependency files and drown the project in its own toolchain.
 */
export async function projectTree({ worktreePath, base, range = 'all' }) {
	const [tracked, untracked, changes] = await Promise.all([
		git(['ls-files'], { cwd: worktreePath }),
		git(['ls-files', '--others', '--exclude-standard'], { cwd: worktreePath }),
		changedFiles({ worktreePath, base, range }),
	]);
	if (!tracked.ok) return { ok: false, error: (tracked.stderr || 'lecture impossible').slice(0, 200) };

	const status = new Map();
	for (const f of changes.ok ? changes.files : []) status.set(f.path, f);

	const paths = new Set();
	for (const line of (tracked.stdout || '').split('\n')) if (line) paths.add(line);
	for (const line of (untracked.stdout || '').split('\n')) if (line) paths.add(line);
	// A deleted file is absent from ls-files, but it is exactly what one wants
	// to see marked in the tree.
	for (const p of status.keys()) paths.add(p);

	const all = [...paths].sort((a, b) => a.localeCompare(b));
	const truncated = all.length > MAX_TREE_FILES;

	return {
		ok: true,
		base,
		truncated,
		total: all.length,
		files: all.slice(0, MAX_TREE_FILES).map((p) => {
			const c = status.get(p);
			return c
				? { path: p, status: c.status, insertions: c.insertions, deletions: c.deletions }
				: { path: p };
		}),
	};
}

/** Refuse anything that resolves outside the workspace. */
function insideWorktree(worktreePath, rel) {
	const target = path.resolve(worktreePath, rel);
	const root = path.resolve(worktreePath);
	return target === root || target.startsWith(root + path.sep);
}

const MAX_DIFF_BYTES = 400_000;

/**
 * The unified diff for one file, base → working tree.
 *
 * `rel` is caller-supplied, so it is checked against the workspace before it
 * reaches git: it arrives from a browser, and `../../` is one keystroke away.
 * It is also passed after `--`, so a path that looks like an option cannot
 * become one.
 */
export async function fileDiff({ worktreePath, base, rel, full = false, range = 'all' }) {
	if (typeof rel !== 'string' || !rel || !insideWorktree(worktreePath, rel)) {
		return { ok: false, error: 'chemin hors du workspace' };
	}
	const rr = await resolveRange({ worktreePath, base, range });
	if (!rr) return { ok: true, path: rel, diff: '' };

	const abs = path.resolve(worktreePath, rel);
	const tracked = await git(['ls-files', '--error-unmatch', '--', rel], { cwd: worktreePath });

	// Untracked: git has no "before" to diff against, so the whole file is new.
	// Outside the slice asked for when that slice stops at a commit.
	if (!tracked.ok && !rr.untracked) return { ok: true, path: rel, diff: '' };
	if (!tracked.ok) {
		let content = '';
		try {
			const st = fs.statSync(abs);
			if (st.size > MAX_DIFF_BYTES) {
				return { ok: true, path: rel, untracked: true, tooLarge: true, size: st.size, diff: '' };
			}
			content = fs.readFileSync(abs, 'utf8');
		} catch {
			return { ok: false, error: 'fichier illisible' };
		}
		const body = content.split('\n').map((l) => `+${l}`).join('\n');
		return {
			ok: true,
			path: rel,
			untracked: true,
			diff: `--- /dev/null\n+++ b/${rel}\n@@ nouveau fichier @@\n${body}`,
		};
	}

	// `full`: the whole file, its changes in place — a context as large as any file.
	const refs = rr.to ? [rr.from, rr.to] : [rr.from];
	const args = ['diff', '--no-color', ...(full ? ['-U1000000'] : []), ...refs, '--', rel];
	const r = await git(args, { cwd: worktreePath });
	if (!r.ok) return { ok: false, error: (r.stderr || 'diff impossible').slice(0, 200) };
	if (r.stdout.length > MAX_DIFF_BYTES) {
		return { ok: true, path: rel, tooLarge: true, size: r.stdout.length, diff: '' };
	}
	// An unchanged file has no diff at all: in full mode, show it as context.
	if (full && !r.stdout.trim() && rr.to) {
		const shown = await git(['show', `${rr.to}:${rel}`], { cwd: worktreePath });
		if (shown.ok && shown.stdout.length <= MAX_DIFF_BYTES) {
			const lines = shown.stdout.replace(/\n$/, '').split('\n');
			const body = lines.map((l) => ` ${l}`).join('\n');
			return { ok: true, path: rel, full: true, diff: `@@ -1,${lines.length} +1,${lines.length} @@\n${body}` };
		}
	}
	if (full && !r.stdout.trim() && !rr.to) {
		const file = readWorkFile({ worktreePath, rel });
		if (file.ok) {
			const lines = file.content.replace(/\n$/, '').split('\n');
			const body = lines.map((l) => ` ${l}`).join('\n');
			return { ok: true, path: rel, full: true, diff: `@@ -1,${lines.length} +1,${lines.length} @@\n${body}` };
		}
	}
	return { ok: true, path: rel, full, diff: r.stdout };
}

/** A content hash: what the editor read, so a save never overwrites a newer file. */
const hashOf = (content) => crypto.createHash('sha1').update(content).digest('hex');

/**
 * Is `rel` a file the user may edit in this worktree?
 *
 * Inside it lexically AND once symlinks are resolved — a link in the checkout
 * could otherwise point anywhere on the disk — and never inside `.git`.
 */
function editablePath(worktreePath, rel) {
	if (typeof rel !== 'string' || !rel || !insideWorktree(worktreePath, rel)) return null;
	if (rel.split(/[\\/]/).includes('.git')) return null;
	const abs = path.resolve(worktreePath, rel);
	try {
		const root = fs.realpathSync(worktreePath);
		const dir = fs.realpathSync(path.dirname(abs));
		if (dir !== root && !dir.startsWith(root + path.sep)) return null;
		if (fs.existsSync(abs) && fs.lstatSync(abs).isSymbolicLink()) {
			const real = fs.realpathSync(abs);
			if (!real.startsWith(root + path.sep)) return null;
		}
	} catch {
		return null;
	}
	return abs;
}

/** A worktree file's text, to edit it. Refuses what cannot be edited as text. */
export function readWorkFile({ worktreePath, rel }) {
	const abs = editablePath(worktreePath, rel);
	if (!abs) return { ok: false, error: 'chemin hors du workspace' };
	let buf;
	try {
		const st = fs.statSync(abs);
		if (!st.isFile()) return { ok: false, error: 'ce n’est pas un fichier' };
		if (st.size > MAX_DIFF_BYTES) return { ok: false, error: 'fichier trop volumineux pour être modifié ici' };
		buf = fs.readFileSync(abs);
	} catch {
		return { ok: false, error: 'fichier introuvable — il a peut-être été supprimé' };
	}
	if (buf.includes(0)) return { ok: false, error: 'fichier binaire : il ne se modifie pas ici' };
	const content = buf.toString('utf8');
	return { ok: true, path: rel, content, hash: hashOf(content) };
}

/**
 * Save a file the user edited.
 *
 * `hash` is what they opened: an agent may have written the same file since,
 * and its change must not be silently overwritten — the save is refused and
 * the editor reloads.
 */
export function writeWorkFile({ worktreePath, rel, content, hash }) {
	if (typeof content !== 'string') return { ok: false, error: 'contenu manquant' };
	if (Buffer.byteLength(content) > MAX_DIFF_BYTES) return { ok: false, error: 'contenu trop volumineux' };
	const current = readWorkFile({ worktreePath, rel });
	if (!current.ok) return current;
	if (current.hash !== hash) {
		return { ok: false, conflict: true, error: 'le fichier a changé depuis son ouverture (l’agent l’a peut-être modifié) : recharge-le avant d’enregistrer' };
	}
	try {
		fs.writeFileSync(path.resolve(worktreePath, rel), content);
	} catch (e) {
		return { ok: false, error: `écriture impossible : ${e?.message ?? e}` };
	}
	return { ok: true, path: rel, hash: hashOf(content) };
}

/**
 * Remove a workspace, in the order that matters.
 *
 * 1. Prune first. This is the only step touching the user's repository; it is
 *    instant and does not depend on the disk. A later failure therefore leaves
 *    bytes to reclaim, never an incoherent repository.
 * 2. Rename to a very short root. Instant — it traverses nothing — and it
 *    shortens every inner path at once, which is what buys back MAX_PATH room.
 * 3. Erase, in the background.
 */
export async function removeWorktree({ repoPath, worktreePath, branch, base, force = false, root }) {
	if (!fs.existsSync(worktreePath)) {
		await git(['worktree', 'prune'], { cwd: repoPath });
		return { ok: true, alreadyGone: true };
	}

	if (!force) {
		const dirty = await isDirty(worktreePath);
		if (dirty.ok && dirty.dirty) {
			return {
				ok: false,
				needsConfirm: true,
				reason: 'dirty',
				count: dirty.count,
				files: dirty.files,
				error: `${dirty.count} fichier(s) non commités seraient perdus`,
			};
		}
		if (branch && base) {
			const merged = await isMerged({ repoPath, branch, base });
			if (merged.ok && !merged.merged) {
				return {
					ok: false,
					needsConfirm: true,
					reason: 'unmerged',
					count: merged.ahead,
					error: `${merged.ahead} commit(s) non fusionnés seraient perdus`,
				};
			}
		}
	}

	// 1. Deregister first.
	await git(['worktree', 'remove', '--force', '--', worktreePath], { cwd: repoPath });
	await git(['worktree', 'prune'], { cwd: repoPath });

	// 2. Move whatever survives out of the way, under a short root.
	let doomed = null;
	if (fs.existsSync(worktreePath)) {
		const gc = gcRoot(root);
		fs.mkdirSync(gc, { recursive: true });
		doomed = path.join(gc, crypto.randomBytes(4).toString('hex'));
		try {
			fs.renameSync(worktreePath, doomed);
		} catch {
			doomed = worktreePath; // rename refused (open handle): erase in place
		}
	}

	return { ok: true, queuedForDeletion: doomed, branch };
}

/**
 * Background eraser.
 *
 * Deletion must never block a click: the traversal alone can exceed five
 * minutes. Failures are expected (open handle, antivirus) and simply retried
 * on the next daemon start, since everything under the gc root is already
 * deregistered and therefore safe to remove at any time.
 */
export function createReaper({ root, log = () => {} } = {}) {
	const queue = [];
	let running = false;

	async function drain() {
		if (running) return;
		running = true;
		while (queue.length) {
			const target = queue.shift();
			try {
				await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3 });
				log(`workspace effacé : ${target}`);
			} catch (e) {
				log(`effacement différé : ${target} (${e?.code ?? e})`);
			}
		}
		running = false;
	}

	return {
		enqueue(target) {
			if (target) queue.push(target);
			void drain();
		},
		/** Sweep leftovers from a previous run. */
		sweep() {
			const gc = gcRoot(root);
			try {
				for (const f of fs.readdirSync(gc)) queue.push(path.join(gc, f));
			} catch {
				/* nothing to sweep */
			}
			void drain();
		},
		get pending() {
			return queue.length;
		},
	};
}

/** Worktrees git currently knows about, for reconciliation. */
export async function listWorktrees(repoPath) {
	const r = await git(['worktree', 'list', '--porcelain'], { cwd: repoPath });
	if (!r.ok) return [];
	const out = [];
	let cur = {};
	for (const line of r.stdout.split('\n')) {
		if (line.startsWith('worktree ')) {
			if (cur.path) out.push(cur);
			cur = { path: line.slice(9) };
		} else if (line.startsWith('branch ')) {
			cur.branch = line.slice(7).replace('refs/heads/', '');
		} else if (line === 'detached') {
			cur.detached = true;
		}
	}
	if (cur.path) out.push(cur);
	return out;
}

// ------------------------------------------------------- existing branches

/** A branch name the user typed or picked: git's own rules, nothing invented. */
export async function isValidBranchName(name, cwd) {
	const n = String(name ?? '').trim();
	if (!n || n.startsWith('-')) return false;
	const r = await git(['check-ref-format', '--branch', n], { cwd });
	return r.ok;
}

/**
 * Every branch of a repository, local and remote, most recent first.
 *
 * Remote branches are named without their remote (`origin/feat/x` → `feat/x`)
 * and merged with the local one of the same name: picking a branch means
 * picking a name, and git checks out whichever side exists. `inUse` is the
 * worktree that already has it checked out — git will not open a branch twice.
 */
export async function listBranches(repoPath) {
	const [refs, trees] = await Promise.all([
		git(
			['for-each-ref', '--sort=-committerdate', '--format=%(refname)%09%(committerdate:unix)%09%(subject)', 'refs/heads', 'refs/remotes'],
			{ cwd: repoPath },
		),
		git(['worktree', 'list', '--porcelain'], { cwd: repoPath }),
	]);
	if (!refs.ok) return { ok: false, error: refs.stderr || refs.error };

	const inUse = new Map();
	let current = null;
	for (const line of (trees.ok ? trees.stdout : '').split('\n')) {
		if (line.startsWith('worktree ')) current = line.slice(9);
		else if (line.startsWith('branch refs/heads/') && current) inUse.set(line.slice(18), current);
	}

	const byName = new Map();
	for (const line of refs.stdout.split('\n').filter(Boolean)) {
		const [ref, when, ...subject] = line.split('\t');
		let name;
		let remote = null;
		if (ref.startsWith('refs/heads/')) name = ref.slice(11);
		else {
			const rest = ref.slice(13); // refs/remotes/
			const slash = rest.indexOf('/');
			if (slash < 0) continue;
			remote = rest.slice(0, slash);
			name = rest.slice(slash + 1);
			if (name === 'HEAD') continue;
		}
		const b = byName.get(name) ?? { name, local: false, remote: null, date: 0, subject: '', inUse: null };
		if (remote) b.remote ??= remote;
		else b.local = true;
		const t = Number(when) * 1000;
		if (t > b.date) {
			b.date = t;
			b.subject = subject.join('\t');
		}
		b.inUse = inUse.get(name) ?? null;
		byName.set(name, b);
	}
	return { ok: true, branches: [...byName.values()].sort((a, b) => b.date - a.date) };
}

/** Where a branch lives in a repository: locally, on a remote, or not at all. */
export async function findBranch(repoPath, name) {
	const local = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { cwd: repoPath });
	if (local.ok) return { local: true, remote: null };
	const remotes = await git(['for-each-ref', '--format=%(refname)', `refs/remotes/*/${name}`], { cwd: repoPath });
	const ref = remotes.ok ? remotes.stdout.split('\n').filter(Boolean)[0] : null;
	if (ref) return { local: false, remote: ref.slice(13, ref.length - name.length - 1) };
	return null;
}

/** Download the remote branches, so one pushed by a colleague can be picked. */
export async function fetchBranches(repoPath) {
	const r = await git(['fetch', '--all', '--prune', '--quiet'], { cwd: repoPath, timeout: 60_000 });
	return r.ok ? { ok: true } : { ok: false, error: (r.stderr || r.error || 'échec').split('\n').pop().slice(0, 200) };
}

/**
 * Open an EXISTING branch in a new worktree: the local one, or a local branch
 * tracking the remote one when only the remote has it.
 */
export async function checkoutWorktree({ repoPath, dest, branch, remote = null }) {
	if (fs.existsSync(dest)) return { ok: false, error: `workspace déjà présent : ${dest}` };
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	const args = remote
		? ['worktree', 'add', '--track', '-b', branch, '--', dest, `${remote}/${branch}`]
		: ['worktree', 'add', '--', dest, branch];
	const r = await git(args, { cwd: repoPath, timeout: 180_000 });
	if (!r.ok) return { ok: false, error: (r.stderr || r.error || 'échec').split('\n').pop().slice(0, 200) };
	return { ok: true, worktreePath: dest, branch };
}

/** Put an existing worktree (a warm spare) on an existing branch. */
export async function switchWorktree({ worktreePath, branch, remote = null }) {
	const args = remote ? ['switch', '--track', '-c', branch, `${remote}/${branch}`] : ['switch', branch];
	const r = await git(args, { cwd: worktreePath, timeout: 120_000 });
	if (!r.ok) return { ok: false, error: (r.stderr || r.error || 'échec').split('\n').pop().slice(0, 200) };
	return { ok: true };
}
