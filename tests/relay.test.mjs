/**
 * The relay (rfc-societes-multi-projets §3.3): devs report to their manager,
 * and nothing is typed into a manager that is not listening.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../src/model/relay.mjs';

const manager = (over = {}) => ({
	id: 'mgr',
	role: 'manager',
	projectId: null,
	missionId: 'mi',
	turnEnded: true,
	blocker: null,
	state: 'idle',
	lastAt: 't0',
	...over,
});
const dev = (over = {}) => ({
	id: 'dev',
	role: 'dev',
	projectId: 'p',
	missionId: 'mi',
	folder: 'api',
	turnEnded: false,
	blocker: null,
	state: 'working',
	lastText: null,
	...over,
});
const world = (...members) => ({ societies: [{ id: 's', managers: members }] });

function relayed() {
	const sent = [];
	const relay = createRelay({ deliver: (id, text) => (sent.push({ id, text }), true) });
	return { relay, sent };
}

test('a dev ending its turn is reported to its manager, with its summary', () => {
	const { relay, sent } = relayed();
	relay.observe(world(manager(), dev()));
	relay.observe(world(manager(), dev({ turnEnded: true, lastText: 'Endpoint /orders ajouté, tests OK.' })));
	assert.deepEqual(sent, [{ id: 'mgr', text: '[dev api] terminé : Endpoint /orders ajouté, tests OK.' }]);
});

test('a dev already done when first seen is not news', () => {
	const { relay, sent } = relayed();
	relay.observe(world(manager(), dev({ turnEnded: true, lastText: 'vieux' })));
	assert.equal(sent.length, 0);
});

test('nothing is typed into a manager that is working or blocked', () => {
	const { relay, sent } = relayed();
	relay.observe(world(manager({ turnEnded: false, state: 'working' }), dev()));
	relay.observe(world(manager({ turnEnded: false, state: 'working' }), dev({ turnEnded: true, lastText: 'fini' })));
	assert.equal(sent.length, 0, 'mid-turn: queued, not typed');

	const blocker = { kind: 'permission', label: 'Bash', hash: 'h' };
	relay.observe(world(manager({ turnEnded: true, blocker, state: 'blocked' }), dev({ turnEnded: true, lastText: 'fini' })));
	assert.equal(sent.length, 0, 'a permission prompt must never receive the text');

	relay.observe(world(manager({ turnEnded: true }), dev({ turnEnded: true, lastText: 'fini' })));
	assert.equal(sent.length, 1, 'delivered once the manager listens');
});

test('several reports are delivered in one paste, then not again', () => {
	const { relay, sent } = relayed();
	const busy = manager({ turnEnded: false, state: 'working', lastAt: 't1' });
	const front = (o) => dev({ id: 'd1', folder: 'front', ...o });
	const back = (o) => dev({ id: 'd2', folder: 'back', ...o });
	relay.observe(world(busy, front(), back()));
	relay.observe(world(busy, front({ turnEnded: true, lastText: 'A' }), back({ turnEnded: true, lastText: 'B' })));
	relay.observe(world(manager({ lastAt: 't2' }), front({ turnEnded: true }), back({ turnEnded: true })));
	assert.equal(sent.length, 1);
	assert.equal(sent[0].text, '[dev front] terminé : A\n[dev back] terminé : B');

	// The transcript has not moved yet: the same pause must not be fed twice.
	relay.observe(world(manager({ lastAt: 't2' }), front({ turnEnded: true }), back({ turnEnded: true })));
	assert.equal(sent.length, 1);
});

test('a blocked dev is reported once per blocker', () => {
	const { relay, sent } = relayed();
	const b = { kind: 'permission', label: 'Bash: npm test', hash: 'x1' };
	relay.observe(world(manager({ lastAt: 'a' }), dev()));
	relay.observe(world(manager({ lastAt: 'b' }), dev({ state: 'blocked', blocker: b })));
	relay.observe(world(manager({ lastAt: 'c' }), dev({ state: 'blocked', blocker: b })));
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /^\[dev api\] bloqué : Bash: npm test/);
});

test('a legacy manager (one project, codes itself) has no devs to hear from', () => {
	const { relay, sent } = relayed();
	relay.observe(world(manager({ projectId: 'p' }), dev()));
	relay.observe(world(manager({ projectId: 'p' }), dev({ turnEnded: true, lastText: 'x' })));
	assert.equal(sent.length, 0);
});

test('a refused delivery keeps the queue for the next tick', () => {
	let accept = false;
	const sent = [];
	const relay = createRelay({ deliver: (id, text) => (accept ? (sent.push(text), true) : false) });
	relay.observe(world(manager(), dev()));
	relay.observe(world(manager(), dev({ turnEnded: true, lastText: 'ok' })));
	assert.deepEqual(relay.pending('mgr'), ['[dev api] terminé : ok']);
	accept = true;
	relay.observe(world(manager({ lastAt: 'later' }), dev({ turnEnded: true, lastText: 'ok' })));
	assert.equal(sent.length, 1);
	assert.deepEqual(relay.pending('mgr'), []);
});
