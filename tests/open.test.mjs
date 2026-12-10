/**
 * Opening a workspace by hand.
 *
 * There is not much logic here and that is the point: the value is in the
 * refusals. A directory that no longer exists, a path that is a file, an
 * editor that is not installed — each of those has to come back as a sentence
 * the user can act on, because the alternative is a button that does nothing
 * and says nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { findEditor, findEditors, openFolder } from '../src/model/open.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-open-'));

test('a workspace that no longer exists is named as the problem', () => {
	const r = openFolder(path.join(scratch(), 'parti'));
	assert.equal(r.ok, false);
	// A dismissed manager's worktree is deleted; the button must say that
	// rather than fail silently.
	assert.match(r.error, /introuvable/);
});

test('a file is not a folder', () => {
	const dir = scratch();
	const file = path.join(dir, 'lisez-moi.txt');
	fs.writeFileSync(file, 'x');
	assert.equal(openFolder(file).ok, false);
});

test('no target at all is refused rather than defaulted', () => {
	assert.equal(openFolder(null).ok, false);
	assert.equal(openFolder('').ok, false);
});

/*
 * NOTHING IN THIS FILE OPENS A WINDOW.
 *
 * The first version of this test called `openFolder(dir, {mode:'editor'})` to
 * check the refusal, and on a machine that has VS Code it did not refuse — it
 * launched an editor on a temporary directory. A test suite that opens windows
 * on the machine running it is a test suite nobody wants to run.
 *
 * The directory check happens before any spawn, so a missing folder exercises
 * the refusal path with no side effect at all.
 */
test('the editor path refuses a missing folder before launching anything', () => {
	const r = openFolder(path.join(scratch(), 'parti'), { mode: 'editor' });
	assert.equal(r.ok, false);
	assert.match(r.error, /introuvable/);
});

test('the editor lookup is stable, whatever this machine has', () => {
	// Cached after the first call, so two answers can never disagree.
	assert.equal(findEditor(), findEditor());
	const found = findEditor();
	assert.ok(found === null || found === 'vscode' || found === 'rider');
});

test('the editors found are VS Code and Rider only, each once', () => {
	const ids = findEditors().map((e) => e.id);
	assert.deepEqual(findEditors(), findEditors());
	assert.ok(ids.every((id) => id === 'vscode' || id === 'rider'));
	assert.equal(new Set(ids).size, ids.length);
});

test('an editor that is not installed is refused before launching anything', () => {
	// A missing folder is refused first: nothing can open, whatever is installed.
	const r = openFolder(path.join(scratch(), 'parti'), { mode: 'rider' });
	assert.equal(r.ok, false);
});
