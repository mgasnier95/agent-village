import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import {
	readTail,
	parseLines,
	digest,
	deriveState,
	deriveBlocker,
	deriveAction,
	shortLabel,
	readAgent,
	readSession,
	readSubagentMeta,
	findSessionFiles,
	clearCache,
	IDLE_MS,
	DONE_MS,
} from '../src/claude/transcripts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const RICH = path.join(FIX, 'session-with-subagents.jsonl');
const PLAIN = path.join(FIX, 'session-no-subagents.jsonl');
const CUT = path.join(FIX, 'session-interrupted.jsonl');

const tmp = (name, content) => {
	const p = path.join(os.tmpdir(), `av-test-${process.pid}-${name}`);
	fs.writeFileSync(p, content, 'utf8');
	return p;
};
const assistant = (blocks) => ({ type: 'assistant', message: { role: 'assistant', content: blocks } });
const user = (blocks) => ({ type: 'user', message: { role: 'user', content: blocks } });
const use = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const result = (id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' });

// ---------------------------------------------------------------- readTail

test('readTail returns the whole file when shorter than the window', () => {
	const p = tmp('short.jsonl', 'line one\nline two\n');
	assert.equal(readTail(p, 1024), 'line one\nline two\n');
});

test('readTail drops the truncated first line of the window', () => {
	const p = tmp('long.jsonl', 'AAAAAAAAAA\nBBBBBBBBBB\nCCCCCCCCCC\n');
	// A 16-byte window lands mid-file, so the first partial line must go.
	const out = readTail(p, 16);
	assert.ok(!out.startsWith('A'), 'partial line survived');
	assert.ok(out.includes('CCCCCCCCCC'));
});

test('readTail never throws on a missing file', () => {
	assert.equal(readTail(path.join(os.tmpdir(), 'av-does-not-exist.jsonl')), '');
});

test('readTail handles an empty file', () => {
	assert.equal(readTail(tmp('empty.jsonl', '')), '');
});

// -------------------------------------------------------------- robustness

test('parseLines survives every kind of malformed input', () => {
	const text = [
		'{"type":"user"}',
		'{"type": broken',
		'',
		'   ',
		'not json at all',
		'null',
		'42',
		'"a string"',
		'{"type":"totally-unknown-kind","weird":true}',
		'{"type":"assistant","message":{"content":"a string not an array"}}',
	].join('\n');
	const entries = parseLines(text);
	assert.equal(entries.length, 3, 'only object entries are kept');
	assert.doesNotThrow(() => digest(entries));
});

test('digest tolerates content shapes it was not designed for', () => {
	const d = digest([
		{ type: 'assistant', message: { content: 'string instead of array' } },
		{ type: 'assistant', message: { content: [null, 42, { type: 'tool_use' }] } },
		{ type: 'assistant', message: null },
		{ type: 'user' },
		{},
	]);
	assert.equal(d.pending.length, 0, 'a tool_use without id is not counted as pending');
});

// ------------------------------------------------------------------ pairing

test('a tool_use without its result is pending', () => {
	const d = digest([assistant([use('t1', 'Bash', { description: 'run tests' })])]);
	assert.equal(d.pending.length, 1);
	assert.equal(d.pending[0].name, 'Bash');
});

test('a tool_use with its result is not pending', () => {
	const d = digest([assistant([use('t1', 'Bash')]), user([result('t1')])]);
	assert.equal(d.pending.length, 0);
});

test('a result whose call fell outside the window is harmless', () => {
	// This is the normal consequence of tail reading: ids we never saw.
	const d = digest([user([result('gone')]), assistant([use('t2', 'Read')])]);
	assert.equal(d.pending.length, 1);
	assert.equal(d.pending[0].id, 't2');
});

test('pairing survives a window that cuts mid-turn', () => {
	const lines = [
		JSON.stringify(assistant([use('early', 'Bash')])),
		JSON.stringify(user([result('early')])),
		JSON.stringify(assistant([use('late', 'Edit', { file_path: 'C:\\work\\demo\\a.ts' })])),
	];
	const full = digest(parseLines(lines.join('\n')));
	assert.equal(full.pending.length, 1);
	// Cutting the head must not turn the resolved call into a pending one.
	const cutText = lines.slice(1).join('\n');
	const cut = digest(parseLines(cutText));
	assert.equal(cut.pending.length, 1);
	assert.equal(cut.pending[0].id, 'late');
});

// -------------------------------------------------------------- state table

test('deriveState covers every row of RFC §3.3', () => {
	const ask = [{ name: 'AskUserQuestion', input: {} }];
	const bash = [{ name: 'Bash', input: {} }];

	assert.equal(deriveState({ pending: ask, ageMs: 0 }), 'blocked');
	assert.equal(deriveState({ pending: [], ageMs: 0, blockedByPty: true }), 'blocked');
	assert.equal(deriveState({ pending: bash, ageMs: 0 }), 'working');
	assert.equal(deriveState({ pending: [], ageMs: 1_000 }), 'thinking');
	assert.equal(deriveState({ pending: [], ageMs: IDLE_MS + 1 }), 'idle');
	assert.equal(deriveState({ pending: [], ageMs: DONE_MS + 1, isSubagent: true }), 'done');
});

test('a blocked agent stays blocked even while a tool is pending', () => {
	// The question outranks the work: it is what the user must act on.
	assert.equal(
		deriveState({ pending: [{ name: 'Bash' }, { name: 'AskUserQuestion' }], ageMs: 0 }),
		'blocked',
	);
});

test('a working subagent past the done threshold is still working', () => {
	assert.equal(
		deriveState({ pending: [{ name: 'Bash' }], ageMs: DONE_MS + 1, isSubagent: true }),
		'working',
	);
});

// ----------------------------------------------------------------- blockers

test('a pending question produces a blocker labelled from its headers', () => {
	const b = deriveBlocker({
		agentId: 'a1',
		pending: [
			{
				name: 'AskUserQuestion',
				input: { questions: [{ header: 'Scoping' }, { header: 'Sous-coll.' }] },
			},
		],
	});
	assert.equal(b.kind, 'question');
	assert.equal(b.label, 'Scoping · Sous-coll.');
	assert.equal(b.hash, 'a1:question:Scoping · Sous-coll.');
});

test('an answered question produces no blocker', () => {
	const d = digest([assistant([use('q', 'AskUserQuestion')]), user([result('q')])]);
	assert.equal(deriveBlocker({ pending: d.pending, agentId: 'a1' }), null);
});

test('the blocker hash is stable, so alerts deduplicate', () => {
	const mk = () =>
		deriveBlocker({
			agentId: 'a1',
			pending: [{ name: 'AskUserQuestion', input: { questions: [{ header: 'H' }] } }],
		});
	assert.equal(mk().hash, mk().hash);
});

test('a permission blocker is distinguishable from a question', () => {
	const b = deriveBlocker({ agentId: 'a1', pending: [], blockedByPty: 'curl *' });
	assert.equal(b.kind, 'permission');
	assert.ok(b.hash.includes('permission'));
});

// ------------------------------------------------------------------- labels

test('shortLabel produces something concrete for every known tool', () => {
	assert.equal(shortLabel('Bash', { description: 'Run the suite' }), 'Run the suite');
	assert.equal(shortLabel('Bash', { command: 'npm test' }), 'npm test');
	assert.equal(shortLabel('Read', { file_path: 'C:\\work\\demo\\src\\index.ts' }), 'index.ts');
	assert.equal(shortLabel('Edit', { file_path: '/work/demo/src/app.tsx' }), 'app.tsx');
	assert.equal(shortLabel('Grep', { pattern: 'TODO' }), 'TODO');
	assert.equal(shortLabel('Agent', { name: 'worker-1' }), 'worker-1');
	assert.equal(shortLabel('SendMessage', { to: 'worker-1' }), '→ worker-1');
	assert.equal(shortLabel('WebSearch', { query: 'example query' }), 'example query');
	assert.equal(shortLabel('Skill', { skill: 'demo-skill' }), 'demo-skill');
	assert.equal(shortLabel('AskUserQuestion', {}), 'attend ta réponse');
});

test('shortLabel falls back to the tool name and never throws', () => {
	assert.equal(shortLabel('BrandNewTool', {}), 'BrandNewTool');
	assert.doesNotThrow(() => shortLabel('Bash', null));
	assert.doesNotThrow(() => shortLabel(undefined, undefined));
});

test('shortLabel clips long values instead of flooding the village', () => {
	const long = shortLabel('Bash', { description: 'x'.repeat(200) });
	assert.ok(long.length <= 48, `got ${long.length}`);
});

test('deriveAction prefers the pending call', () => {
	const d = digest([assistant([use('t', 'Read', { file_path: 'a/b/c.ts' })])]);
	assert.equal(deriveAction(d), 'c.ts');
});

// ----------------------------------------------------------------- fixtures

test('the rich fixture yields a manager and its subagents', () => {
	clearCache();
	const m = readAgent(RICH, { now: Date.now() });
	assert.ok(m, 'fixture unreadable');
	assert.ok(m.toolUseCount > 0, 'no tool calls found');
	assert.ok(typeof m.state === 'string');
});

test('subagent metadata is read from .meta.json, not guessed', () => {
	const dir = path.join(FIX, 'session-with-subagents', 'subagents');
	const metas = fs.readdirSync(dir).filter((f) => f.endsWith('.meta.json'));
	assert.ok(metas.length >= 10, `expected a rich team, got ${metas.length}`);
	const m = readSubagentMeta(path.join(dir, metas[0]));
	assert.ok(m.name);
	assert.ok(m.agentType);
	assert.ok(m.model);
});

test('readSubagentMeta returns null rather than throwing on garbage', () => {
	assert.equal(readSubagentMeta(tmp('bad.meta.json', '{not json')), null);
	assert.equal(readSubagentMeta('/nope/missing.meta.json'), null);
});

test('the interrupted fixture ends on an unanswered tool call', () => {
	clearCache();
	const a = readAgent(CUT, { now: Date.now() });
	assert.ok(a, 'fixture unreadable');
	assert.ok(a.pending.length > 0, 'expected a pending call in an interrupted session');
	assert.equal(deriveState({ pending: a.pending, ageMs: 0 }), 'working');
});

test('the plain fixture has no subagents directory', () => {
	assert.ok(fs.existsSync(PLAIN));
	assert.ok(!fs.existsSync(path.join(FIX, 'session-no-subagents')));
});

// -------------------------------------------------------------------- cache

test('an untouched file is not re-parsed, but its age still advances', () => {
	clearCache();
	const p = tmp('cache.jsonl', JSON.stringify(assistant([use('t', 'Bash')])) + '\n');
	// `now` must sit after the file's real mtime, otherwise ageMs clamps to 0
	// and the assertion below proves nothing.
	const mtime = fs.statSync(p).mtimeMs;
	const a = readAgent(p, { now: mtime + 1_000 });
	const b = readAgent(p, { now: mtime + 2_000 });
	assert.equal(a.pending[0].id, b.pending[0].id, 'cached digest differs');
	assert.equal(a.toolCounts, b.toolCounts, 'digest was rebuilt instead of reused');
	assert.equal(a.ageMs, 1_000);
	assert.equal(b.ageMs, 2_000);
});

test('a changed file invalidates the cache', () => {
	clearCache();
	const p = tmp('invalidate.jsonl', JSON.stringify(assistant([use('t1', 'Bash')])) + '\n');
	assert.equal(readAgent(p).pending[0].id, 't1');
	fs.writeFileSync(
		p,
		JSON.stringify(assistant([use('t1', 'Bash')])) +
			'\n' +
			JSON.stringify(user([result('t1')])) +
			'\n',
		'utf8',
	);
	assert.equal(readAgent(p).pending.length, 0, 'stale digest served from cache');
});

// --------------------------------------------------------------- resolution

test('findSessionFiles returns null for an unknown uuid', () => {
	assert.equal(findSessionFiles('00000000-0000-0000-0000-000000000000'), null);
});

test('readSession returns null rather than throwing for an unknown uuid', () => {
	assert.equal(readSession('00000000-0000-0000-0000-000000000000'), null);
});

// -------------------------------------------------------------- performance

test('the largest fixture is digested well under the frame budget', () => {
	clearCache();
	const size = fs.statSync(RICH).size;
	const t0 = performance.now();
	readAgent(RICH, { now: Date.now() });
	const ms = performance.now() - t0;
	assert.ok(ms < 50, `digest took ${ms.toFixed(1)}ms on ${(size / 1024).toFixed(0)}KB`);
});

test('a cached read is effectively free', () => {
	clearCache();
	readAgent(RICH, { now: Date.now() });
	const t0 = performance.now();
	for (let i = 0; i < 50; i++) readAgent(RICH, { now: Date.now() });
	const ms = performance.now() - t0;
	assert.ok(ms < 50, `50 cached reads took ${ms.toFixed(1)}ms`);
});

/*
 * The end of a turn is what the relay tells a manager about
 * (rfc-societes-multi-projets §3.3), without waiting out IDLE_MS.
 */
test('a turn reads as ended after end_turn, and reopens on the next prompt', () => {
	const asst = (stop, content = [{ type: 'text', text: 'fini' }]) => ({
		type: 'assistant',
		message: { role: 'assistant', stop_reason: stop, content },
	});
	const ended = digest([{ type: 'user', message: { content: 'fais-le' } }, asst('end_turn'), { type: 'system', subtype: 'turn_duration' }]);
	assert.equal(ended.turnEnded, true);
	assert.equal(ended.lastText, 'fini');

	const toolCall = digest([asst('tool_use', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }])]);
	assert.equal(toolCall.turnEnded, false, 'a pending tool call is not the end of a turn');

	const reopened = digest([asst('end_turn'), { type: 'user', message: { content: '[manager] continue' } }]);
	assert.equal(reopened.turnEnded, false);
});
