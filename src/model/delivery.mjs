/**
 * Delivery: from "the work looks right" to an open pull request, one
 * validated step at a time.
 *
 *   1. status         what each project of the member has: changes, commits, a PR
 *   2. proposeCommit  Claude reads the diff and proposes a message
 *   3. commit         the user's message (edited or not), committed
 *   4. proposePr      Claude writes the PR with the uhike-pr-writer skill
 *   5. createPr       pushed and opened with the user's title and body
 *
 * Claude only ever PROPOSES. Every git or gh command that changes something
 * runs here, with what the user validated on screen.
 *
 * A coordinating manager answers for every project of its mission; a dev, or a
 * legacy manager, for its own. Each project gets its own commit and its own PR.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { git } from '../git/repo.mjs';
import { runHeadless, extractJson } from '../claude/headless.mjs';
import { skillsDir } from './skills.mjs';
import { PR_SKILL } from './builtins.mjs';
import { memberTargets, missionName, missionProjectsDetailed, clip } from './missions.mjs';

/** Longest diff handed to Claude for a commit message: past this, the stat says enough. */
const DIFF_BUDGET = 60_000;
export const COMMIT_TITLE_MAX = 200;
const PR_BODY_MAX = 65_000;

/**
 * Files the village itself copied into a worktree: the subagents and skills
 * a dev is equipped with. Untracked there, and never part of the work.
 */
const INSTALLED_DIRS = ['.claude/agents', '.claude/skills'];

function gh(args, { cwd, timeout = 120_000 } = {}) {
	return new Promise((resolve) => {
		execFile('gh', args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (err, stdout, stderr) =>
			resolve({
				ok: !err,
				stdout: String(stdout ?? '').trim(),
				stderr: String(stderr ?? '').trim(),
				error: err ? String(stderr || err.message).trim() : null,
			}),
		);
	});
}

// ------------------------------------------------------------------ targets

/** The projects a member delivers, with what the steps need about each. */
export function deliveryTargets(db, member) {
	const mission = db.mission(member.missionId);
	if (!mission) return [];
	const detailed = missionProjectsDetailed(db, mission);
	return memberTargets(db, member).map((t) => {
		const p = detailed.find((x) => x.worktreePath === t.worktreePath) ?? db.project(member.projectId) ?? null;
		return {
			key: t.folder || p?.id || 'projet',
			folder: t.folder || '',
			name: p?.name ?? t.folder ?? 'projet',
			worktreePath: t.worktreePath,
			base: t.base,
		};
	});
}

function targetOf(db, member, key) {
	const all = deliveryTargets(db, member);
	if (!key && all.length === 1) return all[0];
	return all.find((t) => t.key === key) ?? null;
}

// ------------------------------------------------------------------ staging

/** Untracked files the village installed, kept out of every commit. */
async function installedUntracked(cwd, env) {
	const r = await git(['ls-files', '--others', '--exclude-standard', '--', ...INSTALLED_DIRS], { cwd, env });
	return r.ok && r.stdout ? r.stdout.split('\n').filter(Boolean) : [];
}

/** Stage the work: everything, minus what the village installed. */
async function stageAll(cwd, env) {
	const skip = await installedUntracked(cwd, env);
	const added = await git(['add', '-A'], { cwd, env });
	if (!added.ok) return { ok: false, error: added.stderr || added.error };
	if (skip.length) await git(['rm', '--cached', '-q', '--ignore-unmatch', '--', ...skip], { cwd, env });
	return { ok: true };
}

/**
 * What a commit would contain, read without touching the real index: the
 * staging happens in a throwaway index file.
 */
async function pendingDiff(cwd) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'av-idx-'));
	const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
	try {
		// A copy of the real index, not an empty one: its stat cache spares
		// git from rehashing every file of a large repository.
		const real = await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd });
		let copied = false;
		if (real.ok && real.stdout) {
			try {
				fs.copyFileSync(real.stdout, env.GIT_INDEX_FILE);
				copied = true;
			} catch {
				/* no index yet: start from HEAD */
			}
		}
		if (!copied) await git(['read-tree', 'HEAD'], { cwd, env });
		const staged = await stageAll(cwd, env);
		if (!staged.ok) return staged;
		const [stat, patch, names] = await Promise.all([
			git(['diff', '--cached', '--stat', 'HEAD'], { cwd, env }),
			git(['diff', '--cached', 'HEAD'], { cwd, env }),
			git(['diff', '--cached', '--name-only', 'HEAD'], { cwd, env }),
		]);
		const files = names.ok && names.stdout ? names.stdout.split('\n').filter(Boolean) : [];
		return { ok: true, files, stat: stat.stdout, patch: patch.stdout };
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

/** The base to compare against: the remote's copy when there is one, it is what the PR targets. */
async function baseRef(cwd, base) {
	const remote = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], { cwd });
	return remote.ok ? `origin/${base}` : base;
}

// ------------------------------------------------------------------- status

async function existingPr(cwd, branch) {
	const r = await gh(['pr', 'view', branch, '--json', 'number,url,state,title'], { cwd, timeout: 30_000 });
	if (!r.ok) return null;
	try {
		const pr = JSON.parse(r.stdout);
		return pr?.url ? pr : null;
	} catch {
		return null;
	}
}

export async function deliveryStatus(db, member) {
	const targets = deliveryTargets(db, member);
	if (!targets.length) return { ok: false, error: 'aucun projet dans cette mission' };
	const projects = await Promise.all(
		targets.map(async (t) => {
			if (!fs.existsSync(t.worktreePath)) return { ...t, missing: true, branch: '', pending: [], ahead: 0, pr: null };
			const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: t.worktreePath });
			const branch = head.ok ? head.stdout : '';
			const base = await baseRef(t.worktreePath, t.base);
			const [pending, ahead, pr] = await Promise.all([
				pendingDiff(t.worktreePath),
				git(['rev-list', '--count', `${base}..HEAD`], { cwd: t.worktreePath }),
				branch ? existingPr(t.worktreePath, branch) : null,
			]);
			return {
				key: t.key,
				folder: t.folder,
				name: t.name,
				base: t.base,
				branch,
				pending: pending.ok ? pending.files : [],
				ahead: ahead.ok ? Number(ahead.stdout) || 0 : 0,
				pr,
			};
		}),
	);
	return { ok: true, projects: projects.map(({ worktreePath, ...rest }) => rest) };
}

// ------------------------------------------------------------------- commit

/** The repository's own style: what its last commits look like. */
async function recentSubjects(cwd) {
	const r = await git(['log', '-12', '--format=%s'], { cwd });
	return r.ok ? r.stdout : '';
}

export function commitPrompt({ mission, project, subjects, stat, patch }) {
	const clipped = patch.length > DIFF_BUDGET ? `${patch.slice(0, DIFF_BUDGET)}\n… (diff tronqué)` : patch;
	return [
		'Propose le message de commit de ces changements.',
		'',
		'Règles :',
		'- Imite la langue et le style des derniers commits du dépôt (ci-dessous). À défaut, en français.',
		'- Titre : une ligne, 72 caractères au plus, qui dit ce que le commit apporte.',
		'- Corps : facultatif. Quelques puces « - » seulement si elles aident le relecteur. Pas de signature.',
		'- N’utilise aucun outil : tout est ici.',
		'',
		'Réponds UNIQUEMENT par un objet JSON : {"title": "…", "body": "…"}',
		'',
		`Mission : ${mission}`,
		`Projet : ${project}`,
		'',
		'Derniers commits du dépôt :',
		subjects || '(aucun)',
		'',
		'Fichiers :',
		stat,
		'',
		'Diff :',
		clipped,
	].join('\n');
}

/** One proposal per project that has something to commit. */
export async function proposeCommit(db, member, { run = runHeadless } = {}) {
	const mission = db.mission(member.missionId);
	if (!mission) return { ok: false, error: 'mission inconnue' };
	const targets = deliveryTargets(db, member).filter((t) => fs.existsSync(t.worktreePath));
	const proposals = await Promise.all(
		targets.map(async (t) => {
			const pending = await pendingDiff(t.worktreePath);
			if (!pending.ok || !pending.files.length) return null;
			const fallback = clip(missionName(mission), 72);
			const r = await run({
				prompt: commitPrompt({
					mission: missionName(mission),
					project: t.name,
					subjects: await recentSubjects(t.worktreePath),
					stat: pending.stat,
					patch: pending.patch,
				}),
				cwd: t.worktreePath,
				model: 'sonnet',
				timeoutMs: 3 * 60_000,
			});
			const json = r.ok ? extractJson(r.text) : null;
			const title = String(json?.title ?? '').replace(/\s+/g, ' ').trim();
			return {
				key: t.key,
				name: t.name,
				folder: t.folder,
				files: pending.files,
				stat: pending.stat,
				title: title || fallback,
				body: String(json?.body ?? '').trim(),
				// Shown, so a default title is never mistaken for Claude's.
				warning: title ? '' : `proposition indisponible (${r.ok ? 'réponse illisible' : r.error}) : titre par défaut`,
			};
		}),
	);
	return { ok: true, proposals: proposals.filter(Boolean) };
}

/** Commit one project's work with the message the user validated. */
export async function commitProject(db, member, { key, title, body = '' }) {
	const t = targetOf(db, member, key);
	if (!t) return { ok: false, error: 'projet inconnu dans cette mission' };
	const subject = String(title ?? '').replace(/\s+/g, ' ').trim();
	if (!subject) return { ok: false, error: 'écris un titre de commit' };
	if (subject.length > COMMIT_TITLE_MAX) return { ok: false, error: `titre trop long (${COMMIT_TITLE_MAX} caractères max)` };
	const cwd = t.worktreePath;
	const staged = await stageAll(cwd);
	if (!staged.ok) return { ok: false, error: `${t.name} : ${staged.error}` };
	const nothing = await git(['diff', '--cached', '--quiet'], { cwd });
	if (nothing.ok) return { ok: false, error: `${t.name} : rien à commiter` };
	const text = String(body ?? '').replace(/\r\n/g, '\n').trim();
	// Hooks (lint, tests) run as for any commit: they get time.
	const r = await git(['commit', '-q', '-m', subject, ...(text ? ['-m', text] : [])], { cwd, timeout: 10 * 60_000 });
	if (!r.ok) return { ok: false, error: `${t.name} : commit refusé — ${(r.stderr || r.stdout || r.error || '').slice(0, 600)}` };
	const sha = await git(['rev-parse', '--short', 'HEAD'], { cwd });
	return { ok: true, key: t.key, sha: sha.stdout };
}

// ----------------------------------------------------------------------- PR

/** Where the PR skill lives: the user's own skills first, then the village's library. */
export function findSkill(name, dirs = [path.join(os.homedir(), '.claude', 'skills'), skillsDir()]) {
	for (const d of dirs) {
		const dir = path.join(d, name);
		if (fs.existsSync(path.join(dir, 'SKILL.md'))) return dir;
	}
	return null;
}

/**
 * The ticket a mission was started from, read off its brief: the first line is
 * `<key> — <title>`, and a line `Ticket : <url>` follows (missionFromTicket).
 *
 * Azure DevOps keys are `#8119` and become `AB#8119`, the form GitHub links to
 * Azure Boards; a Jira key (`APP-12`) is kept as it is.
 */
export function ticketOf(text) {
	const t = String(text ?? '');
	const url = /^Ticket : (https?:\/\/\S+)$/m.exec(t)?.[1] ?? null;
	if (!url) return null;
	const key = /^\s*(#\d+|[A-Z][A-Z0-9]+-\d+)\b/.exec(t)?.[1] ?? null;
	const azureId = key?.startsWith('#') ? key.slice(1) : /\/_workitems\/edit\/(\d+)/.exec(url)?.[1] ?? null;
	if (azureId) return { ref: `AB#${azureId}`, id: azureId, url, provider: 'azure' };
	if (key) return { ref: key, id: key, url, provider: 'jira' };
	return null;
}

/** What the PR must say about the ticket, whatever the branch is called. */
export function ticketLines(ticket) {
	if (!ticket) return [];
	return ticket.provider === 'azure'
		? [
				`Ticket de la mission : ${ticket.ref} (${ticket.url}).`,
				`La branche ne porte pas l’ID, mais fais exactement comme si elle s’appelait \`…/${ticket.ref}-…\` : la première ligne de la description est \`${ticket.ref}\`, suivie d’une ligne vide, et le titre suit le format du template avec cet ID (\`#${ticket.id} - …\` ou \`${ticket.ref} - …\`). Ne propose pas de créer de work item.`,
			]
		: [
				`Ticket de la mission : ${ticket.ref} (${ticket.url}).`,
				`Commence le titre par \`${ticket.ref} - \` et mets \`${ticket.ref}\` en première ligne de la description, suivie d’une ligne vide.`,
			];
}

export function prPrompt({ skillDir, branch, base, mission, brief }) {
	const ticket = ticketOf(brief);
	return [
		`Rédige la Pull Request de la branche courante \`${branch}\` vers \`${base}\`, en appliquant le skill ${PR_SKILL} : lis ${path.join(skillDir, 'SKILL.md')} et les références qu’il cite, puis suis-le.`,
		'',
		'Contraintes de ce contexte, qui priment sur le skill :',
		'- Ne publie rien : pas de git push, pas de gh pr create ni gh pr edit, aucun fichier modifié ou créé dans le dépôt.',
		'- Ne pose aucune question. Si la PR est grosse, prends directement la forme « Gros PR ou refactor ».',
		`- La base est \`${base}\` : lis \`git log ${base}..HEAD\` et \`git diff ${base}...HEAD\`.`,
		'- Compte les caractères à la main si le script du skill a besoin d’un fichier.',
		'- Ignore les étapes du skill qui viennent après la publication (captures, work item) : l’utilisateur s’en occupe.',
		'',
		...ticketLines(ticket),
		`Mission qui a produit ces changements : ${mission}`,
		brief ? `Consigne de la mission :\n${clip(brief, 3000)}` : '',
		'',
		'Réponds UNIQUEMENT par un objet JSON : {"title": "…", "body": "…"} — body est le Markdown complet de la description, prêt à publier.',
	]
		.filter((l) => l !== '')
		.join('\n');
}

export async function proposePr(db, member, { key }, { run = runHeadless, skill = findSkill(PR_SKILL) } = {}) {
	const mission = db.mission(member.missionId);
	if (!mission) return { ok: false, error: 'mission inconnue' };
	const t = targetOf(db, member, key);
	if (!t) return { ok: false, error: 'projet inconnu dans cette mission' };
	if (!skill) return { ok: false, error: `skill ${PR_SKILL} introuvable (ni dans ~/.claude/skills, ni dans la bibliothèque du village)` };
	const cwd = t.worktreePath;
	const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
	if (!head.ok) return { ok: false, error: `${t.name} : branche illisible` };
	const base = await baseRef(cwd, t.base);
	const r = await run({
		prompt: prPrompt({ skillDir: skill, branch: head.stdout, base, mission: missionName(mission), brief: mission.text }),
		cwd,
		addDirs: [skill],
		allowedTools: ['Read', 'Glob', 'Grep', 'Skill', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git status:*)', 'Bash(git rev-parse:*)', 'Bash(git branch:*)', 'Bash(gh pr view:*)', 'Bash(ls:*)'],
		disallowedTools: ['Write', 'Edit', 'NotebookEdit', 'Bash(git push:*)', 'Bash(git commit:*)', 'Bash(gh pr create:*)', 'Bash(gh pr edit:*)'],
		timeoutMs: 8 * 60_000,
	});
	if (!r.ok) return { ok: false, error: r.error };
	const json = extractJson(r.text);
	const title = String(json?.title ?? '').replace(/\s+/g, ' ').trim();
	const body = String(json?.body ?? '').trim();
	if (!title || !body) return { ok: false, error: 'la proposition de PR est illisible : relance-la' };
	return { ok: true, key: t.key, name: t.name, branch: head.stdout, base: t.base, title, body, pr: await existingPr(cwd, head.stdout) };
}

/** Push the branch, then open the PR — or update it if the branch has one. */
export async function createPr(db, member, { key, title, body }) {
	const t = targetOf(db, member, key);
	if (!t) return { ok: false, error: 'projet inconnu dans cette mission' };
	const subject = String(title ?? '').replace(/\s+/g, ' ').trim();
	const text = String(body ?? '').replace(/\r\n/g, '\n').trim();
	if (!subject) return { ok: false, error: 'écris un titre de PR' };
	if (!text) return { ok: false, error: 'la description de la PR est vide' };
	if (text.length > PR_BODY_MAX) return { ok: false, error: 'description trop longue pour GitHub' };
	const cwd = t.worktreePath;
	const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
	if (!head.ok || head.stdout === 'HEAD') return { ok: false, error: `${t.name} : pas de branche` };
	const branch = head.stdout;

	const pushed = await git(['push', '-u', 'origin', branch], { cwd, timeout: 5 * 60_000 });
	if (!pushed.ok) return { ok: false, error: `${t.name} : push refusé — ${(pushed.stderr || pushed.error || '').slice(0, 600)}` };

	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'av-pr-'));
	const file = path.join(tmp, 'body.md');
	fs.writeFileSync(file, `${text}\n`);
	try {
		const existing = await existingPr(cwd, branch);
		if (existing && existing.state === 'OPEN') {
			const r = await gh(['pr', 'edit', String(existing.number), '--title', subject, '--body-file', file], { cwd });
			if (!r.ok) return { ok: false, error: `${t.name} : mise à jour de la PR refusée — ${r.error}` };
			return { ok: true, key: t.key, url: existing.url, updated: true };
		}
		const r = await gh(['pr', 'create', '--base', t.base, '--head', branch, '--title', subject, '--body-file', file], { cwd });
		if (!r.ok) return { ok: false, error: `${t.name} : création de la PR refusée — ${r.error}` };
		const url = /https?:\/\/\S+/.exec(r.stdout)?.[0] ?? r.stdout;
		return { ok: true, key: t.key, url, updated: false };
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}
