/**
 * Skill templates.
 *
 * Same bargain as `agents.mjs`: what is stored is exactly what Claude Code
 * reads, so giving a skill to a manager is a copy rather than a translation.
 *
 * ONE DIFFERENCE, AND IT SHAPES THE WHOLE MODULE. A subagent is a file; a
 * skill is a DIRECTORY — `<name>/SKILL.md` plus whatever it bundles beside it,
 * `references/`, `scripts/`, images. Copying only the SKILL.md of a skill that
 * carries scripts installs a skill that describes tools it no longer has, and
 * that failure is silent. Everything here therefore moves whole directories.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
// The rule for what a name may be is Claude Code's, not ours, and it is the
// same rule for both kinds. Shared rather than copied so the two cannot drift.
import { parseTemplate, validName } from './agents.mjs';

export { validName };

/** Resolved per call, never frozen at import — see the note in `agents.mjs`. */
export function skillsDir() {
	return path.join(os.homedir(), '.agent-village', 'skills');
}

/** The file Claude Code looks for. A directory without one is not a skill. */
const ENTRY = 'SKILL.md';

/**
 * Everything a skill bundles besides its `SKILL.md`.
 *
 * Listed, and shown in the interface, because the editor here only edits the
 * `SKILL.md`: a skill that carries scripts is one you should know not to treat
 * as a single text file. Capped — the count is information, an exhaustive walk
 * of a large bundle is not.
 */
function bundledFiles(dir, cap = 40) {
	const out = [];
	const walk = (sub) => {
		if (out.length >= cap) return;
		let entries;
		try {
			entries = fs.readdirSync(path.join(dir, sub), { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (out.length >= cap) return;
			const rel = sub ? `${sub}/${e.name}` : e.name;
			if (e.isDirectory()) walk(rel);
			else if (rel !== ENTRY) out.push(rel);
		}
	};
	walk('');
	return out.sort();
}

function readOne(dir) {
	const raw = fs.readFileSync(path.join(dir, ENTRY), 'utf8');
	const { meta, body } = parseTemplate(raw);
	return {
		name: path.basename(dir),
		description: meta['description'] ?? '',
		/** Claude Code's own frontmatter key, kept under its own name. */
		allowedTools: meta['allowed-tools'] ?? '',
		body,
		raw,
		files: bundledFiles(dir),
	};
}

export function listSkills() {
	try {
		return fs
			.readdirSync(skillsDir(), { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => {
				try {
					return readOne(path.join(skillsDir(), e.name));
				} catch {
					// A directory without a SKILL.md is not a skill, and not an error
					// either: the user may be in the middle of writing one.
					return null;
				}
			})
			.filter(Boolean)
			.sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return [];
	}
}

export function getSkill(name) {
	if (!validName(name)) return null;
	try {
		return readOne(path.join(skillsDir(), name));
	} catch {
		return null;
	}
}

/**
 * Frontmatter keys this editor owns. Everything else in an existing file is
 * carried over untouched — a skill imported from a repository may declare keys
 * this app has never heard of, and dropping them on the first save would be a
 * silent edit of someone else's work.
 */
const OWNED = new Set(['name', 'description', 'allowed-tools']);

function foreignFrontmatter(file) {
	let raw;
	try {
		raw = fs.readFileSync(file, 'utf8');
	} catch {
		return [];
	}
	const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
	if (!m) return [];
	return m[1]
		.split(/\r?\n/)
		.filter((line) => {
			const kv = /^([a-zA-Z_-]+):/.exec(line);
			// Continuation lines of a multi-line value have no key of their own;
			// keeping them keeps the value they belong to intact.
			return line.trim() ? !kv || !OWNED.has(kv[1]) : false;
		});
}

/**
 * Write a skill.
 *
 * Only `SKILL.md` is written, and only its frontmatter is rebuilt: bundled
 * files are never touched, so editing the description of a skill that ships
 * scripts cannot lose them.
 */
export function saveSkill({ name, description = '', allowedTools = '', body = '' }) {
	if (!validName(name)) {
		return { ok: false, error: 'nom invalide : minuscules, chiffres et tirets, 2 à 60 caractères' };
	}

	const dir = path.join(skillsDir(), name);
	const file = path.join(dir, ENTRY);

	const lines = ['---', `name: ${name}`, `description: ${JSON.stringify(String(description))}`];
	if (allowedTools) lines.push(`allowed-tools: ${allowedTools}`);
	lines.push(...foreignFrontmatter(file));
	lines.push('---', '', String(body).replace(/^\n+/, ''));

	try {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, lines.join('\n'), 'utf8');
	} catch (e) {
		return { ok: false, error: String(e?.message ?? e) };
	}
	return { ok: true, name };
}

/** Remove a skill from the library, bundle and all. */
export function removeSkill(name) {
	if (!validName(name)) return { ok: false, error: 'nom invalide' };
	const dir = path.join(skillsDir(), name);
	// The name is validated, but this deletes a directory recursively: the
	// resolved path is re-checked against the library root before anything goes.
	if (!inside(skillsDir(), dir)) return { ok: false, error: 'chemin hors de la bibliothèque' };
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch (e) {
		return { ok: false, error: String(e?.message ?? e) };
	}
	return { ok: true };
}

function inside(root, target) {
	const base = path.resolve(root);
	const full = path.resolve(target);
	return full.startsWith(base + path.sep);
}

/**
 * Copy skills into a freshly claimed workspace.
 *
 * A copy, not a link, for the same reason as subagents: the manager gets the
 * skills as they were the day it was hired, and editing one afterwards never
 * rewrites what an agent is already working from.
 */
export function installInto(worktreePath, names) {
	if (!Array.isArray(names) || !names.length) return { ok: true, installed: [] };

	const dest = path.join(worktreePath, '.claude', 'skills');
	const installed = [];
	try {
		fs.mkdirSync(dest, { recursive: true });
	} catch (e) {
		return { ok: false, error: String(e?.message ?? e) };
	}

	for (const name of names) {
		if (!validName(name)) continue;
		const src = path.join(skillsDir(), name);
		if (!fs.existsSync(path.join(src, ENTRY))) continue;
		try {
			// Whole directory: the bundle is part of the skill.
			fs.cpSync(src, path.join(dest, name), { recursive: true });
			installed.push(name);
		} catch {
			/* one unwritable skill must not fail the hire */
		}
	}
	return { ok: true, installed };
}

/** What a manager currently has in its workspace. */
export function listInWorktree(worktreePath) {
	return listDir(path.join(worktreePath, '.claude', 'skills'));
}

/** Take a skill away from a manager. The library copy is untouched. */
export function removeFromWorktree(worktreePath, name) {
	if (!validName(name)) return { ok: false, error: 'nom invalide' };
	const root = path.join(worktreePath, '.claude', 'skills');
	const dir = path.join(root, name);
	if (!inside(root, dir)) return { ok: false, error: 'chemin hors du workspace' };
	try {
		fs.rmSync(dir, { recursive: true, force: true });
	} catch (e) {
		return { ok: false, error: String(e?.message ?? e) };
	}
	return { ok: true };
}

/**
 * Read the skills a repository already carries.
 *
 * Projects that use skills have usually written good ones; adopting beats
 * retyping them into a form.
 */
export function discoverIn(repoPath) {
	return listDir(path.join(repoPath, '.claude', 'skills'));
}

/**
 * The user's own Claude Code skills, the ones every session sees.
 *
 * Resolved per call like `skillsDir()`, so tests can point HOME elsewhere.
 */
export function userSkillsDir() {
	return path.join(os.homedir(), '.claude', 'skills');
}

/** Skills the user already has in `~/.claude/skills`. */
export function discoverUser() {
	return listDir(userSkillsDir());
}

/** Copy a repository's own skills into the library, bundles included. */
export function importFrom(repoPath, names) {
	return importFromDir(path.join(repoPath, '.claude', 'skills'), names);
}

/** Copy the user's own skills into the library, bundles included. */
export function importFromUser(names) {
	return importFromDir(userSkillsDir(), names);
}

function importFromDir(dir, names) {
	const imported = [];
	for (const name of names ?? []) {
		if (!validName(name)) continue;
		const src = path.join(dir, name);
		if (!fs.existsSync(path.join(src, ENTRY))) continue;
		try {
			fs.mkdirSync(skillsDir(), { recursive: true });
			// Dereferenced: the library keeps its own copy, never a link back
			// into a repository that may move or change under it.
			fs.cpSync(src, path.join(skillsDir(), name), { recursive: true, dereference: true });
			imported.push(name);
		} catch {
			/* skip what cannot be read */
		}
	}
	return { ok: true, imported };
}

function isDir(p) {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** The shared shape of "list the skills in this directory", without bodies. */
function listDir(dir) {
	try {
		return fs
			.readdirSync(dir, { withFileTypes: true })
			// Followed, not just tested: a user often links their skills in from a
			// repository, and a symlink is not `isDirectory()` on its own.
			.filter((e) => e.isDirectory() || (e.isSymbolicLink() && isDir(path.join(dir, e.name))))
			.map((e) => {
				try {
					const s = readOne(path.join(dir, e.name));
					return { name: s.name, description: s.description, files: s.files };
				} catch {
					return null;
				}
			})
			.filter(Boolean)
			.sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return [];
	}
}
