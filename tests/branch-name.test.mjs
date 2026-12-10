import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposeBranch, mentionsBranches, branchPrompt } from '../src/model/branch-name.mjs';

const RULE = { id: 'r', name: 'Noms de branches', body: '`<type>/AB#<ID>-<mots en anglais>`' };
const fakeDb = (procs = [RULE]) => ({
	society: (id) => (id === 's' ? { id: 's', name: 'Uhike', rules: '' } : null),
	societyProcedures: () => procs,
	project: (id) => ({ id, name: 'app', societyId: 's', repoPath: process.cwd(), rules: '' }),
	projectProcedures: () => [],
});
const ticket = { key: '#8118', title: 'Notification voyage annulé', type: 'User Story' };

test('la règle de branche est suivie : le nom proposé par Claude est gardé', async () => {
	let prompt = '';
	const r = await proposeBranch(fakeDb(), { societyId: 's', projectIds: ['p'], title: 'x', text: 'y', ticket }, {
		run: async (o) => {
			prompt = o.prompt;
			return { ok: true, text: '{"branch": "feature/AB#8118-cancelled-trip-notification"}' };
		},
	});
	assert.deepEqual(r, { ok: true, branch: 'feature/AB#8118-cancelled-trip-notification', source: 'procedure' });
	assert.match(prompt, /AB#<ID>/);
	assert.match(prompt, /type : User Story/);
});

test('sans règle de branche, Claude n’est pas appelé et le village nomme', async () => {
	const r = await proposeBranch(fakeDb([]), { societyId: 's', projectIds: ['p'], title: 'Ajout login', text: 't' }, {
		run: async () => assert.fail('pas d’appel attendu'),
	});
	assert.equal(r.source, 'village');
	assert.match(r.branch, /^village\/ajout-login-/);
});

test('un nom invalide ou un échec de Claude retombe sur le nom du village', async () => {
	const bad = await proposeBranch(fakeDb(), { societyId: 's', projectIds: ['p'], title: 'x', text: 'y' }, { run: async () => ({ ok: true, text: '{"branch": "bad..name"}' }) });
	assert.equal(bad.source, 'village');
	const failed = await proposeBranch(fakeDb(), { societyId: 's', projectIds: ['p'], title: 'x', text: 'y' }, { run: async () => ({ ok: false, error: 'boom' }) });
	assert.equal(failed.source, 'village');
	assert.equal((await proposeBranch(fakeDb(), { societyId: 'nope' })).ok, false);
});

test('mentionsBranches et le prompt', () => {
	assert.ok(mentionsBranches('Noms de branches'));
	assert.ok(!mentionsBranches('Parler simplement'));
	assert.match(branchPrompt({ rules: 'R', title: '', text: 'T', ticket: null }), /Pas de ticket/);
});
