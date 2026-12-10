import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/store/db.mjs';
import { archiveMission, relaunchBrief, refreshPrs, removeHistory, RELAUNCH_HEADING } from '../src/model/history.mjs';

function setup() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'av-hist-'));
	const db = openDb(path.join(tmp, 'v.db'));
	return { db, societyId: db.addSociety({ name: 'Uhike' }) };
}

const fakeGh = (state = 'OPEN') => async (args, { cwd }) =>
	args[0] === 'pr' ? { ok: true, stdout: JSON.stringify({ number: 42, url: `https://github.com/u/${path.basename(cwd)}/pull/42`, state, title: 'T' }) } : { ok: false, stdout: '' };

/** A db stand-in: the archive reads only these. */
function fakeDb() {
	const rows = new Map();
	return {
		missionProjects: () => [{ projectId: 'p1', folder: 'app', worktreePath: '/wt/app' }],
		project: (id) => ({ id, name: 'uhike-mobile', repoPath: '/repos/uhike-mobile', rules: '' }),
		projectProcedures: () => [],
		membersOf: () => [{ id: 'm', role: 'manager', projectId: null, sessionId: 'pas-de-transcript' }],
		addHistory: (e) => rows.set(e.id, structuredClone(e)),
		historyEntry: (id) => rows.get(id) ?? null,
		setHistoryPrs: (id, prs) => (rows.get(id).prs = prs),
		removeHistory: (id) => rows.delete(id),
	};
}

const mission = { id: 'mi1', societyId: 's', title: '#8118 Notif', text: '#8118 — Notif\n\nTicket : https://dev.azure.com/x/_workitems/edit/8118', branch: 'feature/AB#8118-x', createdAt: 1 };

test('fermer une mission la garde dans l’historique, avec ses PR', async () => {
	const db = fakeDb();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-h-'));
	const e = await archiveMission(db, mission, { dir, run: fakeGh(), now: 1000 });
	assert.equal(e.title, '#8118 Notif');
	assert.deepEqual(e.prs, [{ project: 'uhike-mobile', number: 42, url: 'https://github.com/u/uhike-mobile/pull/42', state: 'OPEN', title: 'T' }]);
	assert.equal(db.historyEntry('mi1').branch, 'feature/AB#8118-x');
	assert.equal(e.members[0].label, 'manager');
});

test('le brief de relance garde le texte de départ, les PR et la consigne de review, sans s’empiler', async () => {
	const db = fakeDb();
	const e = await archiveMission(db, mission, { dir: os.tmpdir(), run: fakeGh(), now: Date.UTC(2026, 11, 8) });
	e.members = [{ label: 'dev uhike-mobile', report: 'Ajouté la notification.' }];
	const brief = relaunchBrief(e);
	assert.ok(brief.startsWith('#8118 — Notif'));
	assert.match(brief, /même branche `feature\/AB#8118-x`/);
	assert.match(brief, /pull\/42 \(ouverte\)/);
	assert.match(brief, /gh pr view <url> --comments/);
	assert.match(brief, /### dev uhike-mobile\nAjouté la notification\./);
	// Relaunched twice: one recap, not two.
	const again = relaunchBrief({ ...e, text: brief });
	assert.equal(again.split(RELAUNCH_HEADING).length, 2);
});

test('l’état des PR se met à jour, et une entrée se supprime', async () => {
	const db = fakeDb();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-h-'));
	await archiveMission(db, mission, { dir, run: fakeGh('OPEN') });
	const r = await refreshPrs(db, 'mi1', { run: fakeGh('MERGED') });
	assert.equal(r.entry.prs[0].state, 'MERGED');
	assert.ok(removeHistory(db, 'mi1', { dir }).ok);
	assert.equal(db.historyEntry('mi1'), null);
	assert.equal(removeHistory(db, 'mi1', { dir }).ok, false);
});

test('la table d’historique : ajout, lecture par société, suppression', () => {
	const { db, societyId } = setup();
	db.addHistory({ id: 'h1', societyId, title: 't', text: 'x', branch: 'b', projects: [{ name: 'p' }], prs: [], members: [], closedAt: 5 });
	db.addHistory({ id: 'h2', societyId, title: 't2', text: 'x', branch: 'b2', closedAt: 9 });
	assert.deepEqual(db.historyOf(societyId).map((e) => e.id), ['h2', 'h1']);
	assert.equal(db.historyEntry('h1').projects[0].name, 'p');
	db.setHistoryPrs('h1', [{ project: 'p', state: 'MERGED' }]);
	assert.equal(db.historyEntry('h1').prs[0].state, 'MERGED');
	db.removeHistory('h1');
	assert.equal(db.historyOf(societyId).length, 1);
});
