/**
 * Procedures of a society and of its projects: stored, migrated onto an
 * existing database, and handed to each agent in its system prompt.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { openDb } from '../src/store/db.mjs';
import { roleArgs, rulesBlock, devPrompt, managerPrompt } from '../src/model/missions.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-rules-'));

function seed() {
	const db = openDb(path.join(tmp(), 'v.db'));
	const societyId = db.addSociety({ name: 'Acme' });
	db.addProject({ id: 'pfront', societyId, name: 'Front', repoPath: '/r/front', defaultBranch: 'main' });
	db.addProject({ id: 'pback', societyId, name: 'Back', repoPath: '/r/back', defaultBranch: 'main' });
	db.addMission({ id: 'm1', societyId, text: 'Ajouter le login', branch: 'av/login', dir: path.join(tmp(), 'm1') });
	db.addMissionProject({ missionId: 'm1', projectId: 'pfront', folder: 'front', worktreePath: '/m/m1/front' });
	db.addMissionProject({ missionId: 'm1', projectId: 'pback', folder: 'back', worktreePath: '/m/m1/back' });
	return { db, societyId };
}

const promptOf = (args) => args[args.indexOf('--append-system-prompt') + 1];

test('procedures are stored per society and per project', () => {
	const { db, societyId } = seed();
	assert.equal(db.society(societyId).rules, '');
	db.setSocietyRules(societyId, 'Tests avant tout.');
	db.setProjectRules('pfront', 'Composants en OnPush.');
	assert.equal(db.society(societyId).rules, 'Tests avant tout.');
	assert.equal(db.project('pfront').rules, 'Composants en OnPush.');
	assert.equal(db.project('pback').rules, '');
});

test('an existing database gains the columns without losing rows', () => {
	const file = path.join(tmp(), 'old.db');
	const raw = new DatabaseSync(file);
	raw.exec(`CREATE TABLE societies (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
	          CREATE TABLE projects (id TEXT PRIMARY KEY, society_id TEXT NOT NULL, name TEXT NOT NULL,
	            repo_path TEXT NOT NULL UNIQUE, origin TEXT, default_branch TEXT NOT NULL, created_at INTEGER NOT NULL);
	          INSERT INTO societies VALUES ('s1', 'Vieille', 1);
	          INSERT INTO projects VALUES ('p1', 's1', 'Api', '/r/api', NULL, 'main', 1);`);
	raw.close();
	const db = openDb(file);
	assert.equal(db.society('s1').name, 'Vieille');
	assert.equal(db.society('s1').rules, '');
	db.setProjectRules('p1', 'Pas de migration sans revue.');
	assert.equal(db.project('p1').rules, 'Pas de migration sans revue.');
});

test('a dev follows the society rules and its own project, not its neighbour', () => {
	const { db, societyId } = seed();
	db.setSocietyRules(societyId, 'REGLE-SOCIETE');
	db.setProjectRules('pfront', 'REGLE-FRONT');
	db.setProjectRules('pback', 'REGLE-BACK');
	const prompt = promptOf(roleArgs(db, { role: 'dev', missionId: 'm1', projectId: 'pfront' }));
	assert.match(prompt, /REGLE-SOCIETE/);
	assert.match(prompt, /REGLE-FRONT/);
	assert.doesNotMatch(prompt, /REGLE-BACK/);
});

test('the manager gets every rule of the mission, to check the work against them', () => {
	const { db, societyId } = seed();
	db.setSocietyRules(societyId, 'REGLE-SOCIETE');
	db.setProjectRules('pback', 'REGLE-BACK');
	const prompt = promptOf(roleArgs(db, { role: 'manager', missionId: 'm1' }, { port: 1 }));
	assert.match(prompt, /REGLE-SOCIETE/);
	assert.match(prompt, /REGLE-BACK/);
	assert.match(prompt, /vérifie que leur travail les respecte/);
});

test('no rules, no extra text', () => {
	assert.equal(rulesBlock({ society: { name: 'A', rules: '  ' }, projects: [{ name: 'p', rules: '' }] }), '');
	const mission = { text: 'x' };
	assert.doesNotMatch(devPrompt({ mission, project: { name: 'p' }, folder: 'p' }), /PROCÉDURES/);
	assert.doesNotMatch(managerPrompt({ mission, society: { name: 'A' }, projects: [] }), /PROCÉDURES/);
});

test('a legacy manager, which codes itself, gets the rules too', () => {
	const { db, societyId } = seed();
	db.addMission({ id: 'old', societyId, text: 'vieux', branch: 'b', dir: '/w/old', legacy: true });
	db.addMissionProject({ missionId: 'old', projectId: 'pfront', folder: 'old', worktreePath: '/w/old' });
	assert.deepEqual(roleArgs(db, { role: 'manager', missionId: 'old' }), []);
	db.setProjectRules('pfront', 'REGLE-FRONT');
	assert.match(promptOf(roleArgs(db, { role: 'manager', missionId: 'old' })), /REGLE-FRONT/);
});

test('library procedures: chosen per society and per project, given to the right agents', () => {
	const { db, societyId } = seed();
	const commits = db.saveProcedure({ name: 'Commits', description: 'format', body: 'PROC-COMMITS' });
	const angular = db.saveProcedure({ name: 'Angular', body: 'PROC-ANGULAR' });
	const unused = db.saveProcedure({ name: 'Rust', body: 'PROC-RUST' });
	db.setSocietyProcedures(societyId, [commits, 'inconnue']);
	db.setProjectProcedures('pfront', [angular]);
	db.setProjectRules('pfront', 'REGLE-FRONT');
	assert.deepEqual(db.societyProcedures(societyId).map((p) => p.name), ['Commits']);

	const dev = promptOf(roleArgs(db, { role: 'dev', missionId: 'm1', projectId: 'pfront' }));
	assert.match(dev, /## Commits\nPROC-COMMITS/);
	assert.match(dev, /## Angular\nPROC-ANGULAR/);
	// The free text comes after, told apart from the library.
	assert.match(dev, /## Règles en plus\nREGLE-FRONT/);
	assert.doesNotMatch(dev, /PROC-RUST/);
	const back = promptOf(roleArgs(db, { role: 'dev', missionId: 'm1', projectId: 'pback' }));
	assert.doesNotMatch(back, /PROC-ANGULAR/);

	// Edited once, every agent woken afterwards reads the new text.
	db.saveProcedure({ id: commits, name: 'Commits', body: 'PROC-COMMITS-V2' });
	assert.match(promptOf(roleArgs(db, { role: 'manager', missionId: 'm1' }, { port: 1 })), /PROC-COMMITS-V2/);

	assert.deepEqual(db.procedureUsers(angular), { societies: [], projects: ['pfront'] });
	db.removeProcedure(angular);
	assert.deepEqual(db.projectProcedures('pfront'), []);
	assert.equal(db.procedure(unused).name, 'Rust');
});
