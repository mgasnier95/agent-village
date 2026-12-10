/**
 * Hiring — the warm-workspace pool, and waking or stopping a session.
 *
 * Turning a mission into a manager and devs lives in `missions.mjs`; the pool
 * here is keyed by PROJECT (one repository), since that is what a worktree is
 * made from.
 *
 * The measured cost of a fresh workspace is 596ms for the worktree and 37.3s
 * for `pnpm install`, against a 15s criterion in the PRD. That install cost is
 * not download — the store was warm and the run was offline — it is NTFS
 * directory-entry creation, so no cache or network improvement touches it.
 *
 * The answer is a pool: one workspace prepared in advance per project, kept
 * affordable by pnpm's hardlink sharing (nlink 3-4, confirmed at L0). Hiring
 * claims the warm one instantly and starts preparing the next. The 37 seconds
 * still happen; they happen while nobody is waiting.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createWorktree } from '../git/worktree.mjs';
import { worktreesRoot as worktreesRootOf } from '../git/roots.mjs';
import { git } from '../git/repo.mjs';
import { resolveClaudeBin, sanitizedEnv, buildArgs, transcriptExists, PERMISSION_MODE } from '../claude/session.mjs';

const newId = () => crypto.randomBytes(6).toString('hex');

/** Which install command, if any, this repository needs. */
export function detectInstall(dir) {
	const has = (f) => fs.existsSync(path.join(dir, f));
	if (!has('package.json')) return null;
	if (has('pnpm-lock.yaml')) return ['pnpm', ['install', '--prefer-offline', '--frozen-lockfile']];
	if (has('yarn.lock')) return ['yarn', ['install', '--prefer-offline']];
	if (has('package-lock.json')) return ['npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund']];
	return null;
}

export function runInstall(dir, log) {
	const spec = detectInstall(dir);
	if (!spec) return Promise.resolve({ ok: true, skipped: true });
	const [cmd, args] = spec;
	log?.(`installation des dépendances (${cmd})…`);

	// pnpm/npm/yarn are .cmd shims on Windows, which execFile cannot launch
	// directly. `shell: true` would work but concatenates the arguments
	// unescaped — Node deprecates it for that reason, and it is precisely the
	// pattern refused everywhere else in this codebase. Going through
	// `cmd.exe /c` keeps the arguments as a vector.
	const [bin, argv] =
		process.platform === 'win32' ? ['cmd.exe', ['/c', cmd, ...args]] : [cmd, args];

	return new Promise((resolve) => {
		import('node:child_process').then(({ execFile }) => {
			execFile(
				bin,
				argv,
				{ cwd: dir, timeout: 15 * 60_000, windowsHide: true },
				(err) => resolve({ ok: !err, error: err ? String(err.message).slice(0, 200) : null }),
			);
		});
	});
}

/**
 * The warm-workspace pool.
 *
 * Spares are anonymous: a workspace is created on a throwaway branch and only
 * gets its real branch name when a mission claims it. That is what makes the
 * claim instant — renaming a branch costs nothing, installing does not.
 */
export function createPool({ root, log = () => {}, size = 1 } = {}) {
	/** projectId → [{worktreePath, branch, base}] */
	const spares = new Map();
	/** projectId → true while a spare is being prepared */
	const preparing = new Map();

	async function prepareOne(project) {
		if (preparing.get(project.id)) return;
		const have = spares.get(project.id) ?? [];
		if (have.length >= size) return;
		preparing.set(project.id, true);
		try {
			const created = await createWorktree({
				repoPath: project.repoPath,
				societyId: project.id, // directory key: w/<project8>/spare…
				managerId: `spare${newId().slice(0, 3)}`,
				mission: 'spare workspace',
				base: project.defaultBranch,
				root,
			});
			if (!created.ok) {
				log(`pool ${project.name} : ${created.error}`);
				return;
			}
			await runInstall(created.worktreePath, log);
			const list = spares.get(project.id) ?? [];
			list.push({ ...created, base: project.defaultBranch });
			spares.set(project.id, list);
			log(`pool ${project.name} : 1 workspace prêt`);
		} finally {
			preparing.delete(project.id);
		}
	}

	return {
		/**
		 * Adopt spares left on disk by a previous run.
		 *
		 * The pool lives in memory only, so without this every daemon restart
		 * ignored the workspaces already prepared and built another one — a full
		 * node_modules install each time, accumulating silently. Three spares for
		 * a pool of one were observed after a handful of restarts.
		 *
		 * A directory is a free spare when no manager in the store claims it.
		 * Anything beyond `size` is handed to the reaper rather than kept.
		 */
		async adopt(projects, { managers = [], onSurplus } = {}) {
			const claimed = new Set(
				managers.map((m) => path.resolve(m.worktreePath ?? '')).filter(Boolean),
			);
			for (const project of projects) {
				const dir = path.join(worktreesRootOf(root), String(project.id).slice(0, 8));
				let entries;
				try {
					entries = fs.readdirSync(dir);
				} catch {
					continue;
				}
				const free = [];
				for (const name of entries) {
					if (!name.startsWith('spare')) continue;
					const full = path.resolve(path.join(dir, name));
					if (claimed.has(full)) continue;
					const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: full });
					if (!head.ok) continue;
					free.push({ worktreePath: full, branch: head.stdout, base: project.defaultBranch });
				}
				const keep = free.slice(0, size);
				if (keep.length) {
					spares.set(project.id, keep);
					log(`pool ${project.name} : ${keep.length} workspace(s) récupéré(s)`);
				}
				for (const surplus of free.slice(size)) {
					log(`pool ${project.name} : workspace en trop, mis au rebut`);
					await onSurplus?.(project, surplus);
				}
			}
		},

		/** Keep every project stocked, in the background. */
		replenish(projects) {
			for (const s of projects) void prepareOne(s).catch(() => {});
		},
		claim(projectId) {
			const list = spares.get(projectId) ?? [];
			return list.shift() ?? null;
		},
		count: (projectId) => (spares.get(projectId) ?? []).length,
		isPreparing: (projectId) => Boolean(preparing.get(projectId)),
		all() {
			return [...spares.entries()].map(([id, list]) => ({ projectId: id, ready: list.length }));
		},
	};
}

/**
 * Wake an orphan.
 *
 * A daemon restart kills every PTY, but the worktree, the branch and the
 * transcript all survive. `--resume` on the imposed session id picks the
 * conversation back up exactly where it stopped, which is what makes restarting
 * the daemon a non-destructive act rather than a loss of work.
 */
export async function wakeManager({ db, ptys, managerId, extra = [], hasTranscript = transcriptExists }) {
	const m = db.managers().find((x) => x.id === managerId);
	if (!m) return { ok: false, error: 'manager inconnu' };
	if (ptys.has(managerId)) return { ok: false, error: 'cette session tourne déjà' };
	if (!fs.existsSync(m.worktreePath)) {
		return { ok: false, error: 'workspace disparu — impossible de reprendre' };
	}

	const { env } = sanitizedEnv();
	const spawned = ptys.spawn(managerId, {
		bin: resolveClaudeBin(),
		// `extra` carries the member's role (system prompt, MCP config): neither
		// is part of the resumed conversation, so both are given again.
		//
		// A session that quit before writing a line (the folder-trust prompt
		// answered "No", a crash at boot) has nothing to resume: `--resume`
		// would fail. It starts again under the same id, on its original task.
		args: hasTranscript(m.sessionId)
			? ['--resume', m.sessionId, ...extra, '--permission-mode', PERMISSION_MODE]
			: buildArgs({ sessionId: m.sessionId, mission: m.mission, label: String(m.mission ?? '').slice(0, 40), extra }),
		cwd: m.worktreePath,
		env,
		autoTrust: true,
	});
	if (!spawned.ok) return { ok: false, error: spawned.error };

	db.updateManager(managerId, { state: 'thinking', pid: spawned.pid, endedAt: null });
	return { ok: true, managerId, sessionId: m.sessionId };
}

/** Stop a manager's session. The workspace and branch are left untouched. */
export function stopManager({ db, ptys, managerId }) {
	const m = db.managers().find((x) => x.id === managerId);
	if (!m) return { ok: false, error: 'manager inconnu' };
	ptys.kill(managerId);
	db.updateManager(managerId, { state: 'idle', pid: null, endedAt: Date.now() });
	return { ok: true, managerId, worktreePath: m.worktreePath, branch: m.branch };
}
