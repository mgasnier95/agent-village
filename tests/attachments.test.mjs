import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ATTACHMENTS_FOLDER, attachmentsBlock, createAttachments, safeName } from '../src/model/attachments.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-att-'));

test('un nom de fichier ne sort jamais de son dossier', () => {
	assert.equal(safeName('../../etc/passwd'), 'passwd');
	assert.equal(safeName('C:\\Users\\moi\\capture écran.png'), 'capture écran.png');
	assert.equal(safeName('.env'), 'env');
	assert.equal(safeName('a/b/<script>.js'), '_script_.js');
	assert.equal(safeName(''), 'fichier');
});

test('un fichier attend, puis part dans la mission, sans écraser son voisin', () => {
	const stash = createAttachments({ dir: tmp() });
	const a = stash.stage('capture.png', Buffer.from('png1'));
	const b = stash.stage('capture.png', Buffer.from('png2'));
	assert.equal(a.ok, true);
	assert.match(a.id, /^[a-f0-9]{16}$/);
	assert.equal(stash.has(a.id), true);

	const mission = tmp();
	const files = stash.take([a.id, b.id], mission);
	assert.deepEqual(files.map((f) => f.name), ['capture.png', 'capture-2.png']);
	assert.equal(fs.readFileSync(path.join(mission, ATTACHMENTS_FOLDER, 'capture-2.png'), 'utf8'), 'png2');
	// Taken once: the staging slot is gone.
	assert.equal(stash.has(a.id), false);
	assert.match(attachmentsBlock(files), /Pièces jointes[\s\S]*capture\.png/);
	assert.equal(attachmentsBlock([]), '');
});

test('refuse un fichier vide ou trop lourd, et un identifiant qui n’en est pas un', () => {
	const stash = createAttachments({ dir: tmp() });
	assert.equal(stash.stage('x', Buffer.alloc(0)).ok, false);
	assert.equal(stash.stage('x', Buffer.alloc(26 * 1024 * 1024)).ok, false);
	assert.equal(stash.has('../x'), false);
	assert.equal(stash.discard('../../x').ok, false);
});

test('ce qui n’a jamais été lancé est balayé après un jour', () => {
	const stash = createAttachments({ dir: tmp() });
	const a = stash.stage('vieux.txt', Buffer.from('x'));
	assert.equal(stash.sweep(Date.now()), 0);
	assert.equal(stash.sweep(Date.now() + 25 * 3600 * 1000), 1);
	assert.equal(stash.has(a.id), false);
});
