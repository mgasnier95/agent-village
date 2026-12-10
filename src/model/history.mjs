/**
 * The history of finished missions, and how to pick one up again.
 *
 * Closing a mission used to erase it: worktrees, directory and database row
 * all went, and only the branch survived in each repository. When a pull
 * request then came back with review comments, the next mission started from
 * nothing — no brief, no record of what had been done, no link to the PR.
 *
 * Now a closing mission leaves a record behind: its brief, branch and
 * projects, its pull requests, what each member last reported, and a copy of
 * every member's conversation (Claude Code deletes its own after a month).
 * "Relancer" turns that record into a new mission on the same branch, whose
 * brief says what was already done and where to look.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../store/db.mjs';
import { findSessionFiles, readAgent } from '../claude/transcripts.mjs';
import { missionProjectsDetailed, missionName } from './missions.mjs';

/** Where the conversations of finished missions are kept. */
export const HISTORY_DIR = path.join(HOME, 'history');

/** What one member's last report may weigh in the record and in a relaunch brief. */
const REPORT_MAX = 4000;

/** The heading a relaunch adds: stripped on a second relaunch, never nested. */
export const RELAUNCH_HEADING = '## Reprise d’une mission précédente';

function gh(args, { cwd, timeout = 30_000 } = {}) {
	return new Promise((resolve) => {
		execFile('gh', args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (err, stdout) =>
			resolve({ ok: !err, stdout: String(stdout ?? '').trim() }),
		);
	});
}

const clip = (s, n) => {
	const t = String(s ?? '').trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The pull request of a branch in one repository, if GitHub has one. */
export async function prOf(repoPath, branch, { run = gh } = {}) {
	if (!repoPath || !branch) return null;
	const r = await run(['pr', 'view', branch, '--json', 'number,url,state,title'], { cwd: repoPath });
	if (!r.ok) return null;
	try {
		const pr = JSON.parse(r.stdout);
		return pr?.url ? { number: pr.number, url: pr.url, state: pr.state, title: pr.title ?? '' } : null;
	} catch {
		return null;
	}
}

/**
 * Record a mission that is closing. Called BEFORE its worktrees go, and never
 * allowed to stop the closing: a mission that cannot be archived still closes.
 */
export async function archiveMission(db, mission, { dir = HISTORY_DIR, run = gh, now = Date.now() } = {}) {
	if (!mission) return null;
	const projects = missionProjectsDetailed(db, mission).map((p) => ({
		projectId: p.id,
		name: p.name,
		folder: p.folder,
		repoPath: p.repoPath,
	}));
	// A legacy mission has no mission_projects: its one member's project.
	if (!projects.length) {
		for (const m of db.membersOf(mission.id)) {
			const p = m.projectId ? db.project(m.projectId) : null;
			if (p && !projects.some((x) => x.projectId === p.id)) projects.push({ projectId: p.id, name: p.name, folder: '', repoPath: p.repoPath });
		}
	}

	const prs = [];
	for (const p of projects) {
		const pr = await prOf(p.repoPath, mission.branch, { run });
		if (pr) prs.push({ project: p.name, ...pr });
	}

	const where = path.join(dir, mission.id);
	const members = [];
	for (const m of db.membersOf(mission.id)) {
		const project = m.projectId ? db.project(m.projectId) : null;
		const label = m.role === 'dev' ? `dev ${project?.name ?? m.projectId}` : 'manager';
		const files = findSessionFiles(m.sessionId);
		let report = '';
		let transcript = null;
		if (files?.transcript) {
			report = clip(readAgent(files.transcript)?.lastText, REPORT_MAX);
			try {
				fs.mkdirSync(where, { recursive: true });
				transcript = path.join(where, `${label.replace(/[^a-z0-9-]+/gi, '-')}.jsonl`);
				fs.copyFileSync(files.transcript, transcript);
			} catch {
				transcript = null;
			}
		}
		members.push({ role: m.role, label, project: project?.name ?? null, sessionId: m.sessionId, report, transcript });
	}

	const entry = {
		id: mission.id,
		societyId: mission.societyId,
		title: mission.title || missionName(mission),
		text: mission.text,
		branch: mission.branch,
		projects,
		prs,
		members,
		createdAt: mission.createdAt ?? null,
		closedAt: now,
		transcriptsDir: members.some((m) => m.transcript) ? where : null,
	};
	db.addHistory(entry);
	return entry;
}

/** The PRs again, as GitHub sees them now: open, merged, closed. */
export async function refreshPrs(db, id, { run = gh } = {}) {
	const entry = db.historyEntry(id);
	if (!entry) return { ok: false, error: 'mission introuvable dans l’historique' };
	const prs = [];
	for (const p of entry.projects) {
		const pr = await prOf(p.repoPath, entry.branch, { run });
		if (pr) prs.push({ project: p.name, ...pr });
	}
	db.setHistoryPrs(id, prs);
	return { ok: true, entry: db.historyEntry(id) };
}

const STATE_FR = { OPEN: 'ouverte', MERGED: 'fusionnée', CLOSED: 'fermée' };

/**
 * The brief of a mission that picks up a finished one: the original brief,
 * then what was done, where the PRs are, and what to do first.
 */
export function relaunchBrief(entry, { date = new Date(entry.closedAt ?? Date.now()) } = {}) {
	const original = String(entry.text ?? '').split(RELAUNCH_HEADING)[0].trim();
	const lines = [
		original,
		'',
		RELAUNCH_HEADING,
		`Cette mission reprend « ${entry.title} », fermée le ${date.toLocaleDateString('fr-FR')}, sur la même branche \`${entry.branch}\` : le travail déjà fait est dans cette branche.`,
	];
	if (entry.prs?.length) {
		lines.push('', 'Pull requests :');
		for (const pr of entry.prs) lines.push(`- ${pr.project} : ${pr.url} (${STATE_FR[pr.state] ?? pr.state})`);
		lines.push(
			'',
			'Commence par lire les retours de chaque PR ouverte — commentaires de review (`gh pr view <url> --comments`) et CI (`gh pr checks <url>`) — puis corrige ce qui est demandé, sans refaire ce qui est déjà fait.',
		);
	} else {
		lines.push('', 'Aucune PR n’avait été ouverte : vérifie où en était le travail avant de continuer.');
	}
	const reports = (entry.members ?? []).filter((m) => m.report);
	if (reports.length) {
		lines.push('', 'Derniers comptes rendus de la mission précédente :');
		for (const m of reports) lines.push('', `### ${m.label}`, m.report);
	}
	if (entry.transcriptsDir) {
		lines.push('', `Conversations complètes de la mission précédente (JSONL), à consulter au besoin : ${entry.transcriptsDir}`);
	}
	return lines.join('\n');
}

/** Forget a finished mission, and its copied conversations. */
export function removeHistory(db, id, { dir = HISTORY_DIR } = {}) {
	if (!db.historyEntry(id)) return { ok: false, error: 'mission introuvable dans l’historique' };
	db.removeHistory(id);
	const where = path.join(dir, String(id));
	if (path.dirname(where) === dir) fs.rmSync(where, { recursive: true, force: true });
	return { ok: true };
}
