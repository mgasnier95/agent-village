/**
 * Files attached to a mission: screenshots, specs, logs — what the team
 * should look at.
 *
 * The page uploads each file as soon as it is chosen, before the mission
 * exists: it is STAGED under a random id. Launching the mission moves the
 * staged files into its directory, `pieces-jointes/`, where the manager and
 * every dev can read them (Claude reads images too). What is staged and never
 * used is swept after a day.
 *
 * The page names a file only by its id: the daemon decides every path, and a
 * file name is reduced to a safe base name before it touches the disk.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME } from '../store/db.mjs';

export const UPLOADS_DIR = path.join(HOME, 'uploads');
/** One screenshot or a PDF, not a dataset. */
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export const ATTACHMENTS_PER_MISSION = 20;
/** Where a mission keeps its attachments, inside its directory. */
export const ATTACHMENTS_FOLDER = 'pieces-jointes';
const STALE_MS = 24 * 3600 * 1000;
const ID = /^[a-f0-9]{16}$/;

/** `../../etc/passwd` → `passwd`, `Capture d’écran.png` → `Capture d_écran.png`. */
export function safeName(name) {
	const base = path.basename(String(name ?? '').replace(/\\/g, '/'));
	const clean = base
		.replace(/[^\p{L}\p{N}._\- ()]+/gu, '_')
		.replace(/^[.\s]+/, '')
		.trim()
		.slice(-100);
	return clean || 'fichier';
}

/** `a.png`, then `a-2.png`, `a-3.png`… in one folder. */
function uniqueIn(dir, name) {
	if (!fs.existsSync(path.join(dir, name))) return name;
	const ext = path.extname(name);
	const stem = name.slice(0, name.length - ext.length);
	for (let i = 2; ; i++) {
		const next = `${stem}-${i}${ext}`;
		if (!fs.existsSync(path.join(dir, next))) return next;
	}
}

export function createAttachments({ dir = UPLOADS_DIR } = {}) {
	const slot = (id) => path.join(dir, id);
	/** The one file in a staging slot, or null. */
	const fileIn = (id) => {
		if (!ID.test(String(id))) return null;
		try {
			const [name] = fs.readdirSync(slot(id));
			return name ? { name, path: path.join(slot(id), name) } : null;
		} catch {
			return null;
		}
	};

	return {
		/** Keep an uploaded file until a mission takes it. */
		stage(name, buffer) {
			if (!Buffer.isBuffer(buffer) || !buffer.length) return { ok: false, error: 'fichier vide' };
			if (buffer.length > ATTACHMENT_MAX_BYTES) return { ok: false, error: 'fichier trop lourd (25 Mo max)' };
			const id = crypto.randomBytes(8).toString('hex');
			const file = safeName(name);
			fs.mkdirSync(slot(id), { recursive: true });
			fs.writeFileSync(path.join(slot(id), file), buffer);
			return { ok: true, id, name: file, size: buffer.length };
		},

		has(id) {
			return fileIn(id) !== null;
		},

		discard(id) {
			if (!ID.test(String(id))) return { ok: false, error: 'pièce jointe inconnue' };
			fs.rmSync(slot(id), { recursive: true, force: true });
			return { ok: true };
		},

		/** Move staged files into a mission's folder; returns their final paths. */
		take(ids, missionDir) {
			const dest = path.join(missionDir, ATTACHMENTS_FOLDER);
			const out = [];
			for (const id of ids) {
				const f = fileIn(id);
				if (!f) continue;
				fs.mkdirSync(dest, { recursive: true });
				const name = uniqueIn(dest, f.name);
				const target = path.join(dest, name);
				try {
					fs.renameSync(f.path, target);
				} catch {
					// Another volume: copy, then drop the staged one.
					fs.copyFileSync(f.path, target);
				}
				fs.rmSync(slot(id), { recursive: true, force: true });
				out.push({ name, path: target });
			}
			return out;
		},

		/** Forget what was uploaded and never launched with. */
		sweep(now = Date.now()) {
			let removed = 0;
			let entries = [];
			try {
				entries = fs.readdirSync(dir);
			} catch {
				return 0;
			}
			for (const id of entries) {
				try {
					if (now - fs.statSync(slot(id)).mtimeMs > STALE_MS) {
						fs.rmSync(slot(id), { recursive: true, force: true });
						removed++;
					}
				} catch {
					/* gone meanwhile */
				}
			}
			return removed;
		},
	};
}

/** The paragraph appended to a mission's brief: where its files are. */
export function attachmentsBlock(files) {
	if (!files.length) return '';
	return [
		'Pièces jointes (à consulter, les images comprises) :',
		...files.map((f) => `- ${f.path}`),
	].join('\n');
}
