import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { azureOrgUrl, createTickets, jiraSiteUrl, stage } from '../src/model/tickets.mjs';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'av-tickets-')), 'tickets.json');

/** A fake tracker: answers by URL pattern, records every call. */
function fakeFetch(routes) {
	const calls = [];
	const fn = async (url, init = {}) => {
		calls.push({ url, init });
		for (const [pattern, reply] of routes) {
			if (pattern.test(url)) {
				const r = typeof reply === 'function' ? reply(url, init) : reply;
				const status = r.status ?? 200;
				return {
					status,
					ok: status >= 200 && status < 300,
					text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})),
				};
			}
		}
		return { status: 404, ok: false, text: async () => '{}' };
	};
	fn.calls = calls;
	return fn;
}

test('normalise une organisation Azure et un site Jira', () => {
	assert.equal(azureOrgUrl('uhike'), 'https://dev.azure.com/uhike');
	assert.equal(azureOrgUrl('https://dev.azure.com/uhike/The%20Office/_boards'), 'https://dev.azure.com/uhike');
	assert.equal(azureOrgUrl('uhike.visualstudio.com'), 'https://uhike.visualstudio.com');
	assert.equal(azureOrgUrl(''), null);
	assert.equal(jiraSiteUrl('acme'), 'https://acme.atlassian.net');
	assert.equal(jiraSiteUrl('https://acme.atlassian.net/jira/software/projects'), 'https://acme.atlassian.net');
});

test('range un état dans une des trois colonnes', () => {
	assert.equal(stage('New'), 'todo');
	assert.equal(stage('To Do', 'new'), 'todo');
	assert.equal(stage('Active'), 'doing');
	assert.equal(stage('In Progress', 'indeterminate'), 'doing');
	assert.equal(stage('Code Review', 'indeterminate'), 'review');
	assert.equal(stage('Resolved'), 'review');
});

const azureRoutes = (overrides = []) => [
	...overrides,
	[/connectionData/, { body: { authenticatedUser: { providerDisplayName: 'Moi' } } }],
	[/wiql/, { body: { workItems: [{ id: 12 }, { id: 7 }] } }],
	[
		/workitemsbatch/,
		{
			body: {
				value: [
					{ id: 7, fields: { 'System.Title': 'Bug login', 'System.State': 'Active', 'System.WorkItemType': 'Bug', 'System.TeamProject': 'The Office', 'Microsoft.VSTS.Common.Priority': 1 } },
					{ id: 12, fields: { 'System.Title': 'Export CSV', 'System.State': 'New', 'System.WorkItemType': 'User Story', 'System.TeamProject': 'The Office', 'System.IterationPath': 'The Office\\Sprint 42' } },
				],
			},
		},
	],
];

test('Azure : se connecte, garde le jeton hors de la page, liste mes tickets', async () => {
	const file = tmpFile();
	const fetchImpl = fakeFetch(azureRoutes());
	const t = createTickets({ file, fetchImpl });
	assert.equal(t.status().connected, false);

	const r = await t.connect({ provider: 'azure', site: 'uhike', project: 'The Office', token: 'secret-pat' });
	assert.equal(r.ok, true, r.error);
	assert.equal(r.user, 'Moi');
	assert.equal(r.site, 'https://dev.azure.com/uhike');
	assert.ok(!JSON.stringify(r).includes('secret-pat'));
	assert.ok(!JSON.stringify(t.status()).includes('secret-pat'));
	if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

	// Basic auth with an empty user, as Azure wants a PAT.
	const auth = fetchImpl.calls[0].init.headers.Authorization;
	assert.equal(auth, `Basic ${Buffer.from(':secret-pat').toString('base64')}`);
	// Scoped to the project, assigned to me, open only.
	const wiql = fetchImpl.calls.find((c) => /wiql/.test(c.url));
	assert.match(wiql.url, /\/The%20Office\/_apis\/wit\/wiql/);
	assert.match(JSON.parse(wiql.init.body).query, /@Me/);

	const list = await t.list();
	assert.equal(list.ok, true);
	// The query's order is kept: most recently changed first.
	assert.deepEqual(list.tickets.map((x) => x.key), ['#12', '#7']);
	const bug = list.tickets[1];
	assert.equal(bug.stage, 'doing');
	assert.equal(bug.priority, '1');
	assert.equal(bug.url, 'https://dev.azure.com/uhike/The%20Office/_workitems/edit/7');
	assert.equal(list.tickets[0].sprint, 'Sprint 42');
});

test('refuse un jeton invalide et ne garde rien', async () => {
	const file = tmpFile();
	const t = createTickets({ file, fetchImpl: fakeFetch([[/connectionData/, { status: 401 }]]) });
	const r = await t.connect({ provider: 'azure', site: 'uhike', token: 'bad' });
	assert.equal(r.ok, false);
	assert.match(r.error, /jeton/);
	assert.equal(fs.existsSync(file), false);
	assert.equal(t.status().connected, false);
});

test('Azure : une page de connexion (203) est un refus, pas une réponse', async () => {
	const t = createTickets({ file: tmpFile(), fetchImpl: fakeFetch([[/connectionData/, { status: 203, body: '<html>' }]]) });
	const r = await t.connect({ provider: 'azure', site: 'uhike', token: 'x' });
	assert.equal(r.ok, false);
	assert.match(r.error, /refusé/);
});

test('Jira Cloud : email et jeton, API 3, statuts par catégorie', async () => {
	const fetchImpl = fakeFetch([
		[/myself/, { body: { displayName: 'Moi Jira' } }],
		[
			/search\/jql/,
			{
				body: {
					issues: [
						{ id: '1', key: 'APP-3', fields: { summary: 'Payer', status: { name: 'En cours', statusCategory: { key: 'indeterminate' } }, issuetype: { name: 'Story' }, priority: { name: 'High' }, project: { name: 'App' } } },
					],
				},
			},
		],
	]);
	const t = createTickets({ file: tmpFile(), fetchImpl });
	const r = await t.connect({ provider: 'jira', site: 'acme', email: 'me@x.io', token: 'tok', project: 'APP' });
	assert.equal(r.ok, true, r.error);
	assert.equal(r.user, 'Moi Jira');
	const search = fetchImpl.calls.find((c) => /search/.test(c.url));
	assert.match(decodeURIComponent(search.url), /assignee = currentUser\(\).*project = "APP"/);
	const list = await t.list();
	assert.deepEqual(list.tickets[0], {
		id: '1',
		key: 'APP-3',
		title: 'Payer',
		type: 'Story',
		state: 'En cours',
		stage: 'doing',
		priority: 'High',
		project: 'App',
		sprint: null,
		updated: null,
		url: 'https://acme.atlassian.net/browse/APP-3',
	});
});

test('Jira Server : sans email, un jeton Bearer et l’API 2', async () => {
	const fetchImpl = fakeFetch([
		[/\/rest\/api\/2\/myself/, { body: { name: 'moi' } }],
		[/\/rest\/api\/2\/search\?/, { body: { issues: [] } }],
	]);
	const t = createTickets({ file: tmpFile(), fetchImpl });
	const r = await t.connect({ provider: 'jira', site: 'https://jira.acme.local', token: 'pat' });
	assert.equal(r.ok, true, r.error);
	assert.equal(fetchImpl.calls[0].init.headers.Authorization, 'Bearer pat');
});

test('se déconnecter efface la connexion', async () => {
	const file = tmpFile();
	const t = createTickets({ file, fetchImpl: fakeFetch(azureRoutes()) });
	await t.connect({ provider: 'azure', site: 'uhike', token: 'x' });
	assert.equal(t.status().connected, true);
	t.disconnect();
	assert.equal(t.status().connected, false);
	assert.equal(fs.existsSync(file), false);
	assert.equal((await t.list()).ok, false);
});

test('lit la description d’un ticket Azure, en texte', async () => {
	const fetchImpl = fakeFetch([
		[/workitems\/7\?/, { body: { fields: { 'System.Description': '<div>Le bouton <b>Payer</b> plante.</div><ul><li>iOS</li><li>Android</li></ul>', 'Microsoft.VSTS.Common.AcceptanceCriteria': '<p>Le paiement passe&nbsp;!</p>' } } }],
		...azureRoutes(),
	]);
	const t = createTickets({ file: tmpFile(), fetchImpl });
	await t.connect({ provider: 'azure', site: 'uhike', token: 'x' });
	const r = await t.detail('7');
	assert.equal(r.ok, true, r.error);
	assert.equal(r.description, 'Le bouton Payer plante.\n\n- iOS\n- Android\n\nCritères d’acceptation :\nLe paiement passe !');
	// The reference goes into a URL: anything but a number is refused.
	assert.equal((await t.detail('7/../../x')).ok, false);
});

test('lit la description d’un ticket Jira Cloud (document Atlassian)', async () => {
	const adf = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Exporter en CSV.' }] }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'trajets' }] }] }] }] };
	const fetchImpl = fakeFetch([
		[/myself/, { body: { displayName: 'Moi' } }],
		[/search\/jql/, { body: { issues: [] } }],
		[/issue\/APP-3\?/, { body: { fields: { description: adf } } }],
	]);
	const t = createTickets({ file: tmpFile(), fetchImpl });
	await t.connect({ provider: 'jira', site: 'acme', email: 'a@b.c', token: 'x' });
	const r = await t.detail('APP-3');
	assert.equal(r.description, 'Exporter en CSV.\n\n- trajets');
	assert.equal((await t.detail('APP-3?x=1')).ok, false);
});
