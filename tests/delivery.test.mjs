/**
 * Built-in procedures and delivery: the ticket's drill-me rule reaches only
 * ticket missions, and a commit carries the user's message and nothing the
 * village installed. Claude is faked; git is real.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { openDb } from '../src/store/db.mjs';
import { git } from '../src/git/repo.mjs';
import { roleArgs, managerSkills } from '../src/model/missions.mjs';
import {
	seedBuiltins,
	isTicketMission,
	TICKET_PROCEDURE_ID,
	DELIVERY_PROCEDURE_ID,
	DRILL_SKILL,
} from '../src/model/builtins.mjs';
import { deliveryStatus, proposeCommit, commitProject, proposePr, findSkill } from '../src/model/delivery.mjs';
import { extractJson } from '../src/claude/headless.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-del-'));
const promptOf = (args) => args[args.indexOf('--append-system-prompt') + 1];

async function makeRepo() {
	const repo = scratch();
	await git(['init', '-q', '-b', 'main'], { cwd: repo });
	await git(['config', 'user.email', 'dev@example.com'], { cwd: repo });
	await git(['config', 'user.name', 'dev'], { cwd: repo });
	fs.writeFileSync(path.join(repo, 'app.ts'), 'x\n');
	await git(['add', '-A'], { cwd: repo });
	await git(['commit', '-q', '-m', 'init'], { cwd: repo });
	await git(['checkout', '-q', '-b', 'village/feat'], { cwd: repo });
	return repo;
}

/** One project, one mission whose dev works directly in the repository. */
async function seed({ text = 'Ajouter le login' } = {}) {
	const db = openDb(path.join(scratch(), 'v.db'));
	seedBuiltins(db);
	db.addSociety({ id: 's1', name: 'uhike' });
	const repo = await makeRepo();
	db.addProject({ id: 'p1', societyId: 's1', name: 'client-fe', repoPath: repo, defaultBranch: 'main' });
	db.addMission({ id: 'm1', societyId: 's1', text, branch: 'village/feat', dir: scratch() });
	db.addMissionProject({ missionId: 'm1', projectId: 'p1', folder: 'front', worktreePath: repo });
	db.addManager({ id: 'mgr', missionId: 'm1', role: 'manager', projectId: null, mission: text, sessionId: 's-mgr', worktreePath: db.mission('m1').dir, branch: 'village/feat', state: 'idle' });
	db.addManager({ id: 'dev', missionId: 'm1', role: 'dev', projectId: 'p1', mission: text, sessionId: 's-dev', worktreePath: repo, branch: 'village/feat', state: 'idle' });
	return { db, repo, dev: db.manager('dev'), mgr: db.manager('mgr') };
}

const TICKET = 'AB#42 — Login\n\nTicket : https://dev.azure.com/uhike/_workitems/edit/42\nIssue · New';

test('built-ins are seeded once, and a deleted one does not come back', () => {
	const db = openDb(path.join(scratch(), 'v.db'));
	seedBuiltins(db);
	assert.ok(db.procedure(TICKET_PROCEDURE_ID));
	assert.ok(db.procedure(DELIVERY_PROCEDURE_ID));
	db.removeProcedure(TICKET_PROCEDURE_ID);
	seedBuiltins(db);
	assert.equal(db.procedure(TICKET_PROCEDURE_ID), null);
});

test('a ticket mission is told to weigh a drill-me interview; another is not', async () => {
	assert.equal(isTicketMission({ text: TICKET }), true);
	assert.equal(isTicketMission({ text: 'Ajouter le login' }), false);

	const plain = await seed();
	const p1 = promptOf(roleArgs(plain.db, plain.mgr, { port: 1 }));
	assert.match(p1, /Livraison : commit et PR/);
	assert.doesNotMatch(p1, /drill-me si besoin/);

	const ticket = await seed({ text: TICKET });
	const p2 = promptOf(roleArgs(ticket.db, ticket.mgr, { port: 1 }));
	assert.match(p2, /drill-me si besoin/);
	assert.match(p2, /Petite demande/);
	// The dev codes; the interview is the manager's.
	const d2 = promptOf(roleArgs(ticket.db, ticket.dev, { port: 1 }));
	assert.doesNotMatch(d2, /drill-me si besoin/);
	assert.match(d2, /Livraison/);
});

test('a built-in ticked on the society appears once', async () => {
	const { db, mgr } = await seed({ text: TICKET });
	db.setSocietyProcedures('s1', [DELIVERY_PROCEDURE_ID]);
	const p = promptOf(roleArgs(db, mgr, { port: 1 }));
	assert.equal(p.split('## Livraison : commit et PR').length - 1, 1);
});

test('drill-me is installed for a ticket mission only, when the library has it', () => {
	const has = () => [DRILL_SKILL];
	assert.deepEqual(managerSkills(['a'], TICKET, has), ['a', DRILL_SKILL]);
	assert.deepEqual(managerSkills(['a'], 'Ajouter le login', has), ['a']);
	assert.deepEqual(managerSkills(['a'], TICKET, () => []), ['a']);
});

test('the commit proposal reads the pending diff without staging anything', async () => {
	const { db, repo, dev } = await seed();
	fs.writeFileSync(path.join(repo, 'app.ts'), 'y\n');
	fs.writeFileSync(path.join(repo, 'login.ts'), 'login\n');
	let seen = '';
	const r = await proposeCommit(db, dev, {
		run: async ({ prompt }) => {
			seen = prompt;
			return { ok: true, text: 'Voici :\n```json\n{"title": "Ajoute le login", "body": "- formulaire"}\n```' };
		},
	});
	assert.equal(r.ok, true);
	assert.equal(r.proposals.length, 1);
	assert.equal(r.proposals[0].title, 'Ajoute le login');
	assert.deepEqual(r.proposals[0].files.sort(), ['app.ts', 'login.ts']);
	assert.match(seen, /login\.ts/);
	const staged = await git(['diff', '--cached', '--name-only'], { cwd: repo });
	assert.equal(staged.stdout, '');
});

test('a failed proposal falls back to the mission title and says so', async () => {
	const { db, repo, dev } = await seed();
	fs.writeFileSync(path.join(repo, 'app.ts'), 'y\n');
	const r = await proposeCommit(db, dev, { run: async () => ({ ok: false, error: 'boom' }) });
	assert.equal(r.proposals[0].title, 'Ajouter le login');
	assert.match(r.proposals[0].warning, /boom/);
});

test('commit uses the validated message and leaves installed skills out', async () => {
	const { db, repo, dev } = await seed();
	fs.writeFileSync(path.join(repo, 'app.ts'), 'y\n');
	fs.mkdirSync(path.join(repo, '.claude', 'skills', 'drill-me'), { recursive: true });
	fs.writeFileSync(path.join(repo, '.claude', 'skills', 'drill-me', 'SKILL.md'), 'x');

	const before = await deliveryStatus(db, dev);
	assert.deepEqual(before.projects[0].pending, ['app.ts']);
	assert.equal(before.projects[0].ahead, 0);

	const r = await commitProject(db, dev, { key: 'front', title: '  Titre   modifié  ', body: 'détail' });
	assert.equal(r.ok, true, r.error);
	const msg = await git(['log', '-1', '--format=%B'], { cwd: repo });
	assert.equal(msg.stdout, 'Titre modifié\n\ndétail');
	const files = await git(['show', '--name-only', '--format=', 'HEAD'], { cwd: repo });
	assert.equal(files.stdout, 'app.ts');

	const after = await deliveryStatus(db, dev);
	assert.deepEqual(after.projects[0].pending, []);
	assert.equal(after.projects[0].ahead, 1);

	assert.equal((await commitProject(db, dev, { key: 'front', title: 'encore' })).ok, false);
	assert.equal((await commitProject(db, dev, { key: 'front', title: ' ' })).ok, false);
});

test('the PR proposal is the skill’s title and body, read from JSON', async () => {
	const { db, dev } = await seed();
	const skillDir = scratch();
	let call = null;
	const r = await proposePr(db, dev, { key: 'front' }, {
		skill: skillDir,
		run: async (opts) => {
			call = opts;
			return { ok: true, text: '{"title": "#42 - Login", "body": "## Description\\n\\nLe login."}' };
		},
	});
	assert.equal(r.ok, true, r.error);
	assert.equal(r.title, '#42 - Login');
	assert.match(r.body, /Le login/);
	assert.match(call.prompt, /SKILL\.md/);
	assert.ok(call.disallowedTools.includes('Bash(git push:*)'));
	assert.deepEqual(call.addDirs, [skillDir]);

	const none = await proposePr(db, dev, { key: 'front' }, { skill: null, run: async () => ({ ok: true, text: '' }) });
	assert.equal(none.ok, false);
});

test('findSkill looks in each directory in turn', () => {
	const a = scratch();
	const b = scratch();
	fs.mkdirSync(path.join(b, 'uhike-pr-writer'));
	fs.writeFileSync(path.join(b, 'uhike-pr-writer', 'SKILL.md'), 'x');
	assert.equal(findSkill('uhike-pr-writer', [a, b]), path.join(b, 'uhike-pr-writer'));
	assert.equal(findSkill('nope', [a, b]), null);
});

test('extractJson finds the object in a chatty answer', () => {
	assert.deepEqual(extractJson('ok {"title":"a"} voilà'), { title: 'a' });
	assert.equal(extractJson('rien'), null);
});

test('le ticket Azure d’une mission devient AB#<id> dans le prompt de PR', async () => {
	const { ticketOf, prPrompt } = await import('../src/model/delivery.mjs');
	const brief = '#8119 — [uDrive] Afficher le no du Travel Plan\n\nTicket : https://dev.azure.com/uhike/The%20Office/_workitems/edit/8119\nIssue · Active';
	assert.deepEqual(ticketOf(brief), { ref: 'AB#8119', id: '8119', url: 'https://dev.azure.com/uhike/The%20Office/_workitems/edit/8119', provider: 'azure' });
	const p = prPrompt({ skillDir: '/s', branch: 'village/8119-udrive', base: 'main', mission: 'm', brief });
	assert.match(p, /Ticket de la mission : AB#8119/);
	assert.match(p, /première ligne de la description est `AB#8119`/);
});

test('un ticket Jira garde sa clé ; une mission sans ticket n’en parle pas', async () => {
	const { ticketOf, prPrompt } = await import('../src/model/delivery.mjs');
	assert.equal(ticketOf('APP-12 — Login\n\nTicket : https://x.atlassian.net/browse/APP-12').ref, 'APP-12');
	assert.equal(ticketOf('Ajoute un bouton'), null);
	assert.doesNotMatch(prPrompt({ skillDir: '/s', branch: 'b', base: 'main', mission: 'm', brief: 'Ajoute un bouton' }), /Ticket de la mission/);
});
