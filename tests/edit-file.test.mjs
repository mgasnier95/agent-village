import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileDiff, readWorkFile, writeWorkFile } from '../src/git/worktree.mjs';

function repo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-edit-'));
	const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
	g('init', '-q', '-b', 'main');
	g('config', 'user.email', 't@t');
	g('config', 'user.name', 't');
	fs.writeFileSync(path.join(dir, 'a.txt'), Array.from({ length: 30 }, (_, i) => `ligne ${i + 1}`).join('\n') + '\n');
	fs.writeFileSync(path.join(dir, 'same.txt'), 'un\ndeux\n');
	g('add', '.');
	g('commit', '-qm', 'init');
	return dir;
}

test('le diff complet montre tout le fichier, le diff normal seulement autour du changement', async () => {
	const dir = repo();
	const p = path.join(dir, 'a.txt');
	fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('ligne 15', 'ligne quinze'));
	const short = await fileDiff({ worktreePath: dir, base: 'main', rel: 'a.txt' });
	const full = await fileDiff({ worktreePath: dir, base: 'main', rel: 'a.txt', full: true });
	assert.doesNotMatch(short.diff, /ligne 1\n/);
	assert.match(full.diff, / ligne 1\n/);
	assert.match(full.diff, / ligne 30/);
	assert.match(full.diff, /\+ligne quinze/);
});

test('un fichier inchangé s’affiche en entier en mode complet', async () => {
	const dir = repo();
	const r = await fileDiff({ worktreePath: dir, base: 'main', rel: 'same.txt', full: true });
	assert.equal(r.diff, '@@ -1,2 +1,2 @@\n un\n deux');
});

test('lire puis enregistrer un fichier ; un fichier changé entre-temps est refusé', () => {
	const dir = repo();
	const r = readWorkFile({ worktreePath: dir, rel: 'same.txt' });
	assert.equal(r.content, 'un\ndeux\n');
	const w = writeWorkFile({ worktreePath: dir, rel: 'same.txt', content: 'un\ntrois\n', hash: r.hash });
	assert.ok(w.ok);
	assert.equal(fs.readFileSync(path.join(dir, 'same.txt'), 'utf8'), 'un\ntrois\n');
	// Stale hash: the agent wrote in between.
	const stale = writeWorkFile({ worktreePath: dir, rel: 'same.txt', content: 'x', hash: r.hash });
	assert.equal(stale.ok, false);
	assert.equal(stale.conflict, true);
	assert.equal(fs.readFileSync(path.join(dir, 'same.txt'), 'utf8'), 'un\ntrois\n');
});

test('hors du workspace, dans .git, par un lien ou binaire : refusé', () => {
	const dir = repo();
	assert.equal(readWorkFile({ worktreePath: dir, rel: '../x' }).ok, false);
	assert.equal(readWorkFile({ worktreePath: dir, rel: '.git/config' }).ok, false);
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'av-out-'));
	fs.writeFileSync(path.join(outside, 'secret'), 's');
	fs.symlinkSync(path.join(outside, 'secret'), path.join(dir, 'lien'));
	assert.equal(readWorkFile({ worktreePath: dir, rel: 'lien' }).ok, false);
	fs.writeFileSync(path.join(dir, 'bin'), Buffer.from([1, 0, 2]));
	assert.match(readWorkFile({ worktreePath: dir, rel: 'bin' }).error, /binaire/);
});
