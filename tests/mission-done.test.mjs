import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markMissionsDone } from '../src/model/world.mjs';

const member = (id, over = {}) => ({
	id,
	role: 'dev',
	missionId: 'mi',
	projectId: `p-${id}`,
	state: 'idle',
	turnEnded: true,
	blocker: null,
	lastAt: '2026-12-04T10:00:00Z',
	...over,
});
const lead = (over = {}) => member('lead', { role: 'manager', projectId: null, lastAt: '2026-12-04T10:05:00Z', ...over });

test('une mission où tout le monde a fini, manager en dernier, est finie', () => {
	const list = [lead(), member('a'), member('b')];
	markMissionsDone(list);
	assert.ok(list.every((m) => m.missionDone));
});

test('un dev encore au travail : pas fini', () => {
	const list = [lead(), member('a', { state: 'working', turnEnded: false })];
	markMissionsDone(list);
	assert.ok(list.every((m) => !m.missionDone));
});

test('un dev bloqué : pas fini', () => {
	const list = [lead(), member('a', { blocker: { kind: 'question', label: '?', hash: 'h' } })];
	markMissionsDone(list);
	assert.equal(list[0].missionDone, false);
});

test('un dev qui a fini après le manager : le manager doit encore le lire', () => {
	const list = [lead(), member('a', { lastAt: '2026-12-04T10:10:00Z' })];
	markMissionsDone(list);
	assert.equal(list[0].missionDone, false);
});

test('des agents arrêtés ne comptent pas comme finis', () => {
	const list = [lead({ state: 'orphan' }), member('a')];
	markMissionsDone(list);
	assert.equal(list[1].missionDone, false);
});

test('les missions sont indépendantes', () => {
	const list = [lead(), member('a'), member('x', { missionId: 'other', turnEnded: false, state: 'working' })];
	markMissionsDone(list);
	assert.deepEqual(list.map((m) => m.missionDone), [true, true, false]);
});

test('un manager seul (sans dev) qui a fini : fini', () => {
	const list = [member('solo', { role: 'manager' })];
	markMissionsDone(list);
	assert.equal(list[0].missionDone, true);
});
