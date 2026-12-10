/**
 * Skill templates.
 *
 * They are stored as the `.claude/skills/<name>/` directories Claude Code
 * already reads, so giving one to a manager is a copy. What is worth testing
 * here is precisely what makes a skill different from a subagent: it is a
 * DIRECTORY. A copy that takes only the SKILL.md installs a skill describing
 * scripts it no longer has, and nothing says so out loud.
 *
 * The second thing worth testing is the editor's honesty: it owns three
 * frontmatter keys and must leave every other one exactly where it found it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'av-sk-'));

/** A scratch home, and the module reading it. */
async function fresh(tag) {
	const home = scratch();
	process.env.USERPROFILE = home;
	process.env.HOME = home;
	const mod = await import(`../src/model/skills.mjs?${tag}=${Date.now()}${Math.random()}`);
	return { home, mod };
}

/** Write a skill directly on disk, bundle included, the way a repo carries one. */
function writeSkill(dir, name, { description = '', body = 'Comment faire.', files = {} } = {}) {
	const root = path.join(dir, name);
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(
		path.join(root, 'SKILL.md'),
		['---', `name: ${name}`, `description: ${JSON.stringify(description)}`, '---', '', body].join('\n'),
		'utf8',
	);
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), content, 'utf8');
	}
	return root;
}

// ---------------------------------------------------------------- names

test('a skill name obeys the same rule as a subagent name', async () => {
	const { mod } = await fresh('names');
	assert.ok(mod.validName('revue-de-securite'));
	// The name is a directory name; traversal is refused rather than escaped.
	assert.equal(mod.validName('../../evil'), false);
	assert.equal(mod.validName('a/b'), false);
	assert.equal(mod.validName('Majuscule'), false);
});

// ------------------------------------------------------------ round trip

test('save then read gives back the same skill', async () => {
	const { mod } = await fresh('rt');

	const saved = mod.saveSkill({
		name: 'revue-securite',
		description: 'Relit le code. Exemple : "vérifie ceci"',
		allowedTools: 'Read, Grep, Bash(npm test:*)',
		body: 'Procède ainsi.\n',
	});
	assert.equal(saved.ok, true, saved.error);

	const back = mod.getSkill('revue-securite');
	assert.equal(back.name, 'revue-securite');
	// Quotes and colons in a description are the usual way frontmatter breaks.
	assert.equal(back.description, 'Relit le code. Exemple : "vérifie ceci"');
	assert.equal(back.allowedTools, 'Read, Grep, Bash(npm test:*)');
	assert.match(back.body, /Procède ainsi/);

	assert.equal(mod.listSkills().length, 1);
});

test('an invalid name is refused before anything reaches the disk', async () => {
	const { home, mod } = await fresh('bad');
	const r = mod.saveSkill({ name: '../evil', body: 'x' });
	assert.equal(r.ok, false);
	assert.match(r.error, /nom invalide/);
	assert.equal(fs.existsSync(path.join(home, '..', 'evil')), false);
});

/*
 * The editor owns three keys. A skill adopted from a repository may declare
 * others, and silently dropping them on the first save is an edit of someone
 * else's work that nobody asked for.
 */
test('frontmatter this editor does not own survives a save', async () => {
	const { mod } = await fresh('foreign');
	const dir = path.join(mod.skillsDir(), 'importe');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, 'SKILL.md'),
		['---', 'name: importe', 'description: "avant"', 'license: MIT', 'version: 3', '---', '', 'corps'].join('\n'),
		'utf8',
	);

	assert.equal(mod.saveSkill({ name: 'importe', description: 'après', body: 'corps' }).ok, true);

	const raw = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
	assert.match(raw, /license: MIT/);
	assert.match(raw, /version: 3/);
	assert.match(raw, /description: "après"/);
	assert.doesNotMatch(raw, /avant/, 'la valeur remplacée ne traîne pas');
});

test('a directory without SKILL.md is not a skill, and not an error either', async () => {
	const { mod } = await fresh('nofile');
	fs.mkdirSync(path.join(mod.skillsDir(), 'brouillon'), { recursive: true });
	assert.deepEqual(mod.listSkills(), []);
	assert.equal(mod.getSkill('brouillon'), null);
});

// ------------------------------------------------------------- the bundle

test('a skill knows what it carries besides its SKILL.md', async () => {
	const { mod } = await fresh('bundle');
	writeSkill(mod.skillsDir(), 'outille', {
		files: { 'scripts/run.py': 'print(1)', 'references/notes.md': '# notes' },
	});

	const s = mod.getSkill('outille');
	assert.deepEqual(s.files, ['references/notes.md', 'scripts/run.py']);
});

test('installing a skill copies the whole directory, not just the SKILL.md', async () => {
	const { mod } = await fresh('install');
	writeSkill(mod.skillsDir(), 'outille', {
		body: 'Lance scripts/run.py.',
		files: { 'scripts/run.py': 'print(1)' },
	});
	writeSkill(mod.skillsDir(), 'simple');

	const wt = scratch();
	const r = mod.installInto(wt, ['outille', 'simple', 'inexistant']);

	assert.equal(r.ok, true);
	assert.deepEqual(r.installed, ['outille', 'simple'], 'un skill absent est ignoré, pas fatal');

	const dest = path.join(wt, '.claude', 'skills');
	assert.ok(fs.existsSync(path.join(dest, 'outille', 'SKILL.md')));
	// The whole point: a skill that describes a script must arrive with it.
	assert.equal(fs.readFileSync(path.join(dest, 'outille', 'scripts', 'run.py'), 'utf8'), 'print(1)');
	assert.ok(fs.existsSync(path.join(dest, 'simple', 'SKILL.md')));
});

test('the copy is a snapshot: editing the skill later leaves the manager alone', async () => {
	const { mod } = await fresh('snap');
	mod.saveSkill({ name: 'gel', description: 'avant', body: 'version une' });

	const wt = scratch();
	mod.installInto(wt, ['gel']);
	mod.saveSkill({ name: 'gel', description: 'après', body: 'version deux' });

	const installed = fs.readFileSync(path.join(wt, '.claude', 'skills', 'gel', 'SKILL.md'), 'utf8');
	assert.match(installed, /version une/);
	assert.doesNotMatch(installed, /version deux/);
});

test('installing nothing is not an error', async () => {
	const { mod } = await fresh('none');
	assert.deepEqual(mod.installInto(scratch(), []), { ok: true, installed: [] });
	assert.deepEqual(mod.installInto(scratch(), undefined), { ok: true, installed: [] });
});

// ------------------------------------------------------- in the workspace

test('a manager’s skills can be listed and taken away', async () => {
	const { mod } = await fresh('wt');
	mod.saveSkill({ name: 'un', description: 'a', body: 'corps un' });
	mod.saveSkill({ name: 'deux', description: 'b', body: 'corps deux' });

	const wt = scratch();
	mod.installInto(wt, ['un', 'deux']);
	assert.deepEqual(
		mod.listInWorktree(wt).map((s) => s.name),
		['deux', 'un'],
	);

	assert.equal(mod.removeFromWorktree(wt, 'un').ok, true);
	assert.deepEqual(
		mod.listInWorktree(wt).map((s) => s.name),
		['deux'],
	);
	// The library is untouched: taking a skill away is not deleting it.
	assert.equal(mod.listSkills().length, 2);
});

test('removing refuses a name that would escape the workspace', async () => {
	const { mod } = await fresh('esc');
	const wt = scratch();
	const r = mod.removeFromWorktree(wt, '../../..');
	assert.equal(r.ok, false);
	assert.ok(fs.existsSync(wt));
});

test('removing something that was never there is not an error', async () => {
	const { mod } = await fresh('gone');
	assert.equal(mod.removeFromWorktree(scratch(), 'jamais-installe').ok, true);
});

test('removing a skill from the library takes its bundle with it', async () => {
	const { mod } = await fresh('rm');
	writeSkill(mod.skillsDir(), 'outille', { files: { 'scripts/run.py': 'print(1)' } });

	assert.equal(mod.removeSkill('outille').ok, true);
	assert.equal(fs.existsSync(path.join(mod.skillsDir(), 'outille')), false);
	assert.deepEqual(mod.listSkills(), []);
});

// ---------------------------------------------------------------- adopt

test('a repository’s own skills can be found and adopted, bundle included', async () => {
	const { mod } = await fresh('adopt');
	const repo = scratch();
	const repoSkills = path.join(repo, '.claude', 'skills');
	writeSkill(repoSkills, 'deploiement', {
		description: 'Déploie',
		files: { 'scripts/deploy.sh': 'echo go' },
	});
	writeSkill(repoSkills, 'revue', { description: 'Relit' });

	const found = mod.discoverIn(repo);
	assert.deepEqual(
		found.map((s) => s.name),
		['deploiement', 'revue'],
	);
	assert.equal(found[0].description, 'Déploie');

	const r = mod.importFrom(repo, ['deploiement', 'inexistant']);
	assert.deepEqual(r.imported, ['deploiement']);
	assert.equal(
		fs.readFileSync(path.join(mod.skillsDir(), 'deploiement', 'scripts', 'deploy.sh'), 'utf8'),
		'echo go',
	);
});

test('the user’s own ~/.claude/skills can be found and adopted, bundle included', async () => {
	const { home, mod } = await fresh('user');
	const mine = path.join(home, '.claude', 'skills');
	writeSkill(mine, 'pr-writer', { description: 'Écrit la PR', files: { 'references/t.md': 'x' } });

	assert.deepEqual(
		mod.discoverUser().map((s) => s.name),
		['pr-writer'],
	);
	const r = mod.importFromUser(['pr-writer', '../evil']);
	assert.deepEqual(r.imported, ['pr-writer']);
	assert.equal(fs.readFileSync(path.join(mod.skillsDir(), 'pr-writer', 'references', 't.md'), 'utf8'), 'x');
});

test('a user skill that is a symlink is found and imported as a real copy', async (t) => {
	const { home, mod } = await fresh('userlink');
	const elsewhere = scratch();
	writeSkill(elsewhere, 'linked', { files: { 'scripts/a.sh': 'echo a' } });
	const mine = path.join(home, '.claude', 'skills');
	fs.mkdirSync(mine, { recursive: true });
	try {
		fs.symlinkSync(path.join(elsewhere, 'linked'), path.join(mine, 'linked'), 'junction');
	} catch {
		t.skip('symlinks unavailable here');
		return;
	}
	assert.deepEqual(
		mod.discoverUser().map((s) => s.name),
		['linked'],
	);
	assert.deepEqual(mod.importFromUser(['linked']).imported, ['linked']);
	const copied = path.join(mod.skillsDir(), 'linked');
	assert.equal(fs.lstatSync(copied).isSymbolicLink(), false);
	assert.equal(fs.readFileSync(path.join(copied, 'scripts', 'a.sh'), 'utf8'), 'echo a');
});

test('discovering in a repository without skills returns nothing, never throws', async () => {
	const { mod } = await fresh('empty');
	assert.deepEqual(mod.discoverIn(scratch()), []);
	assert.deepEqual(mod.discoverIn('C:/nexiste/pas'), []);
});
