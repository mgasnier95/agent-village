/**
 * The name of a mission's new branch, following the user's own procedures.
 *
 * The village creates the branch BEFORE the agent starts, so a naming rule
 * given to the agent arrives too late: it finds itself on a branch already
 * named. The rule has to be applied here, when the mission is composed.
 *
 * Claude only PROPOSES: the name lands in the mission form, where the user
 * reads and edits it before anything is created. With no procedure about
 * branches, the village's own name is proposed and Claude is not called.
 */
import os from 'node:os';
import { runHeadless, extractJson } from '../claude/headless.mjs';
import { branchNameFor, isValidBranchName } from '../git/worktree.mjs';
import { rulesBlock, withProcedures } from './missions.mjs';

/** Does any rule talk about branch names? Otherwise there is nothing to follow. */
export const mentionsBranches = (rules) => /\bbranch|\bbranche/i.test(String(rules ?? ''));

export function branchPrompt({ rules, title, text, ticket }) {
	return [
		'Propose le nom de la branche git d’une nouvelle mission, en appliquant STRICTEMENT les procédures ci-dessous.',
		'',
		rules.trim(),
		'',
		ticket
			? `Ticket : ${ticket.key} — ${ticket.title}${ticket.type ? ` (type : ${ticket.type})` : ''}. Sur Azure DevOps, l’ID d’un ticket « #8118 » s’écrit AB#8118 dans une branche.`
			: 'Pas de ticket.',
		title ? `Titre de la mission : ${title}` : '',
		`Mission :\n${String(text ?? '').slice(0, 2000)}`,
		'',
		'N’utilise aucun outil et ne pose aucune question.',
		'Réponds UNIQUEMENT par un objet JSON : {"branch": "…"}',
	]
		.filter((l) => l !== '')
		.join('\n');
}

/**
 * Propose a branch name for a mission being composed.
 * Always answers: the village's name when there is no rule or Claude fails.
 */
export async function proposeBranch(db, { societyId, projectIds = [], title = '', text = '', ticket = null }, { run = runHeadless } = {}) {
	const fallback = branchNameFor(title || text);
	const society = withProcedures(db, db.society(societyId), 'society');
	if (!society) return { ok: false, error: 'société inconnue' };
	const projects = projectIds
		.map((id) => withProcedures(db, db.project(String(id)), 'project'))
		.filter((p) => p && p.societyId === society.id);
	const rules = rulesBlock({ society, projects });
	if (!mentionsBranches(rules)) return { ok: true, branch: fallback, source: 'village' };

	const cwd = projects[0]?.repoPath ?? os.tmpdir();
	const r = await run({
		prompt: branchPrompt({ rules, title, text, ticket }),
		cwd,
		model: 'haiku',
		disallowedTools: ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch'],
		timeoutMs: 90_000,
	});
	const branch = r.ok ? String(extractJson(r.text)?.branch ?? '').trim() : '';
	if (!branch || !(await isValidBranchName(branch, projects[0]?.repoPath ?? cwd))) {
		return { ok: true, branch: fallback, source: 'village', warning: r.ok ? 'nom proposé invalide' : r.error };
	}
	return { ok: true, branch, source: 'procedure' };
}
