import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { changedFiles, branchCommits, fileDiff } from '../src/git/worktree.mjs';

/** main, then a branch with two commits and some work in progress. */
function repo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-range-'));
	const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
	const w = (f, c) => fs.writeFileSync(path.join(dir, f), c);
	g('init', '-q', '-b', 'main');
	g('config', 'user.email', 't@t');
	g('config', 'user.name', 't');
	w('base.txt', 'base\n');
	g('add', '.');
	g('commit', '-qm', 'init');
	g('checkout', '-qb', 'feature');
	w('one.txt', '1\n');
	g('add', '.');
	g('commit', '-qm', 'premier');
	const first = g('rev-parse', 'HEAD');
	w('two.txt', '2\n');
	g('add', '.');
	g('commit', '-qm', 'second');
	// main moves on: it must never show up, reversed, in the branch's diff.
	g('checkout', '-q', 'main');
	w('main-only.txt', 'm\n');
	g('add', '.');
	g('commit', '-qm', 'main avance');
	g('checkout', '-q', 'feature');
	w('base.txt', 'base modifiée\n');
	w('new.txt', 'nouveau\n');
	return { dir, first };
}

const paths = (r) => r.files.map((f) => f.path).sort();

test('chaque tranche de la branche montre ses fichiers, jamais ceux de main', async () => {
	const { dir, first } = repo();
	const base = 'main';
	assert.deepEqual(paths(await changedFiles({ worktreePath: dir, base })), ['base.txt', 'new.txt', 'one.txt', 'two.txt']);
	assert.deepEqual(paths(await changedFiles({ worktreePath: dir, base, range: 'committed' })), ['one.txt', 'two.txt']);
	assert.deepEqual(paths(await changedFiles({ worktreePath: dir, base, range: 'uncommitted' })), ['base.txt', 'new.txt']);
	assert.deepEqual(paths(await changedFiles({ worktreePath: dir, base, range: `commit:${first}` })), ['one.txt']);
});

test('les commits de la branche, du plus récent au plus ancien', async () => {
	const { dir } = repo();
	const c = await branchCommits({ worktreePath: dir, base: 'main' });
	assert.deepEqual(c.map((x) => x.subject), ['second', 'premier']);
});

test('le diff d’un fichier suit la tranche choisie', async () => {
	const { dir, first } = repo();
	const committed = await fileDiff({ worktreePath: dir, base: 'main', rel: 'base.txt', range: 'committed' });
	assert.equal(committed.diff, '');
	const wip = await fileDiff({ worktreePath: dir, base: 'main', rel: 'base.txt', range: 'uncommitted' });
	assert.match(wip.diff, /\+base modifiée/);
	const one = await fileDiff({ worktreePath: dir, base: 'main', rel: 'one.txt', range: `commit:${first}` });
	assert.match(one.diff, /\+1/);
	const untracked = await fileDiff({ worktreePath: dir, base: 'main', rel: 'new.txt', range: 'committed' });
	assert.equal(untracked.diff, '');
});
