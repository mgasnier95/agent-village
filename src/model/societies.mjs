/**
 * Society and project lifecycle — adding a repository to the village.
 *
 * A PROJECT is one git repository; a SOCIETY is a named group of projects
 * (rfc-societes-multi-projets §2). Adding a repository adds a project, to the
 * society named — or to the first one, created on the spot if there is none.
 *
 * Every path here returns {ok, ...} rather than throwing. These are actions a
 * user triggers by typing, so the ways they go wrong (unreachable URL, already
 * added, refused protocol, folder that cannot be made into a repository) must
 * each produce a readable sentence, never a stack trace in a browser console.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SOCIETY_NAME } from '../store/db.mjs';
import { isRepo, initRepo, readRepoInfo, cloneRepo, validateRemoteUrl } from '../git/repo.mjs';

const newId = () => crypto.randomBytes(6).toString('hex');

/**
 * Looks like a remote rather than a folder.
 *
 * Deliberately over-inclusive: anything carrying a scheme is routed to URL
 * validation, which refuses what it does not know. Being too narrow here was a
 * real defect — `ext::sh -c …` matched no scheme, fell through to the folder
 * branch, and was rejected only because no such folder existed. Safe by
 * accident is not safe: the transport must be named and refused, not missed.
 *
 * A Windows drive path keeps its single colon and no slashes, so `C:\work`
 * stays a folder.
 */
export function looksLikeUrl(s) {
	const t = String(s ?? '').trim();
	if (!t) return false;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(t)) return true; // scheme://
	if (t.includes('::')) return true; // git transport helper, e.g. ext::
	return /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:/.test(t); // scp-like
}

/**
 * Which society a new project goes into.
 *
 * Named explicitly, it must exist. Unnamed, it goes to the first society, and
 * a village with none gets its default one: adding a repository must never
 * fail for want of somewhere to put it.
 */
export function resolveSociety(db, societyId) {
	if (societyId) {
		const s = db.society(societyId);
		return s ? { ok: true, society: s } : { ok: false, error: 'société inconnue' };
	}
	const first = db.societies()[0];
	if (first) return { ok: true, society: first };
	const id = newId();
	db.addSociety({ id, name: DEFAULT_SOCIETY_NAME });
	return { ok: true, society: db.society(id), created: true };
}

export async function addFromPath(db, dir, { societyId } = {}) {
	const target = String(dir ?? '').trim();
	if (!target) return { ok: false, error: 'chemin vide' };
	if (!fs.existsSync(target)) return { ok: false, error: `chemin introuvable : ${target}` };
	if (!fs.statSync(target).isDirectory()) return { ok: false, error: 'ce n’est pas un dossier' };
	// Checked before anything touches the folder: initialising a repository in
	// it for a society that does not exist would be a side effect for nothing.
	if (societyId && !db.society(societyId)) return { ok: false, error: 'société inconnue' };

	// A folder that is not yet a repository is not a refusal: git is how the
	// village isolates agents, so it is set up rather than demanded. Only the
	// remote stays optional — a purely local project is a full project.
	let initialised = false;
	if (!(await isRepo(target))) {
		const init = await initRepo(target);
		if (!init.ok) return { ok: false, error: init.reason };
		initialised = true;
	}

	const info = await readRepoInfo(target);
	if (!info) return { ok: false, error: 'dépôt illisible' };

	// The toplevel is what identifies a project: pointing at a subdirectory of
	// an already-added repository must not create a duplicate — and a project
	// belongs to one society only.
	const existing = db.projectByPath(info.repoPath);
	if (existing) {
		const owner = db.society(existing.societyId);
		return { ok: false, error: `déjà présent : « ${existing.name} » dans « ${owner?.name ?? '?'} »` };
	}

	const soc = resolveSociety(db, societyId);
	if (!soc.ok) return soc;

	const id = newId();
	db.addProject({
		id,
		societyId: soc.society.id,
		name: info.name,
		repoPath: info.repoPath,
		origin: info.origin,
		defaultBranch: info.defaultBranch,
	});
	return {
		ok: true,
		id,
		name: info.name,
		origin: info.origin,
		societyId: soc.society.id,
		societyName: soc.society.name,
		cloned: false,
		initialised,
	};
}

export async function addFromUrl(db, url, { root, societyId } = {}) {
	const v = validateRemoteUrl(url);
	if (!v.ok) return { ok: false, error: v.reason };
	if (societyId && !db.society(societyId)) return { ok: false, error: 'société inconnue' };

	const cloned = await cloneRepo(v.url, { root });
	if (!cloned.ok) return { ok: false, error: cloned.reason };

	const added = await addFromPath(db, cloned.dest, { societyId });
	if (!added.ok) {
		// The clone succeeded but the project did not: do not leave a stray
		// checkout behind on disk.
		try {
			fs.rmSync(cloned.dest, { recursive: true, force: true });
		} catch {
			/* best effort */
		}
		return added;
	}
	return { ...added, cloned: true, path: cloned.dest };
}

/** Single entry point: decide by shape rather than making the user choose. */
export async function addProject(db, input, opts = {}) {
	const s = String(input ?? '').trim();
	if (!s) return { ok: false, error: 'indique un dossier ou une URL' };

	// Refused before routing, because it is neither a URL nor a path: a leading
	// dash is an option-injection attempt, and it must be named as one rather
	// than fall through to "folder not found", which would be the right answer
	// for the wrong reason.
	if (s.startsWith('-')) {
		return { ok: false, error: 'entrée invalide : ne peut pas commencer par « - » (lue comme une option)' };
	}
	if (/[\r\n\0]/.test(s)) {
		return { ok: false, error: 'entrée invalide : caractère de contrôle' };
	}

	return looksLikeUrl(s) ? addFromUrl(db, s, opts) : addFromPath(db, path.resolve(s), opts);
}

/**
 * Removing a project drops it from the village, never from the disk.
 *
 * The repository may be the user's own working copy, added by path. Deleting
 * it because they removed a card would be unforgivable. A project some mission
 * still works in is refused: its worktrees hang off this repository.
 */
export function removeProject(db, id) {
	const found = db.project(id);
	if (!found) return { ok: false, error: 'projet inconnu' };
	const using = db.missionsUsing(id);
	if (using.length) {
		return {
			ok: false,
			error: `projet utilisé par ${using.length} mission(s) — congédie d’abord leurs membres`,
		};
	}
	db.removeProject(id);
	return { ok: true, id, keptOnDisk: found.repoPath };
}

/** A project changes society; its missions, if any, stay where they were born. */
export function moveProject(db, id, societyId) {
	const found = db.project(id);
	if (!found) return { ok: false, error: 'projet inconnu' };
	if (!db.society(societyId)) return { ok: false, error: 'société inconnue' };
	if (db.missionsUsing(id).length) {
		return { ok: false, error: 'projet utilisé par une mission en cours — termine-la d’abord' };
	}
	db.moveProject(id, societyId);
	return { ok: true, id, societyId };
}

const cleanName = (name) => String(name ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 60);

export function createSociety(db, name) {
	const n = cleanName(name);
	if (!n) return { ok: false, error: 'donne un nom à la société' };
	const id = newId();
	db.addSociety({ id, name: n });
	return { ok: true, id, name: n };
}

export function renameSociety(db, id, name) {
	if (!db.society(id)) return { ok: false, error: 'société inconnue' };
	const n = cleanName(name);
	if (!n) return { ok: false, error: 'nom vide' };
	db.renameSociety(id, n);
	return { ok: true, id, name: n };
}

/**
 * Removing a society removes its projects from the village — never from the
 * disk — and is refused while any mission is still running in it: those
 * missions own worktrees and live sessions.
 */
export function removeSociety(db, id) {
	const found = db.society(id);
	if (!found) return { ok: false, error: 'société inconnue' };
	const missions = db.missionsOf(id);
	if (missions.length) {
		return {
			ok: false,
			error: `${missions.length} mission(s) en cours — congédie d’abord leurs membres`,
		};
	}
	const kept = db.projectsOf(id).map((p) => p.repoPath);
	db.removeSociety(id);
	return { ok: true, id, keptOnDisk: kept };
}
