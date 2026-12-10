/**
 * The user's tickets, from Azure DevOps or Jira.
 *
 * One connection at a time, kept in its own file next to the database, readable
 * by the user only: it holds a personal access token. The token goes to the
 * tracker the user named and nowhere else — the page only ever learns whether
 * a connection exists, never the token itself.
 *
 * Tickets are fetched on demand and normalised to one shape, so the page draws
 * an Azure work item and a Jira issue the same way.
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../store/db.mjs';

export const TICKETS_FILE = path.join(HOME, 'tickets.json');
const TIMEOUT_MS = 15_000;
const MAX_TICKETS = 100;

/** Azure states that mean "nothing left to do", whatever the process. */
const AZURE_CLOSED = ['Closed', 'Done', 'Removed', 'Completed', 'Cut'];

/** Where a ticket stands, in three columns every tracker can map to. */
export function stage(state, category) {
	const c = String(category ?? '').toLowerCase();
	if (c === 'done') return 'done';
	const s = String(state ?? '').toLowerCase();
	if (/(review|resolved|test|qa|valid|recette|vérif|verif)/.test(s)) return 'review';
	if (c === 'indeterminate' || /(progress|active|doing|committed|cours|develop|dev)/.test(s)) return 'doing';
	return 'todo';
}

/** `uhike`, `dev.azure.com/uhike` or a full URL: always `https://dev.azure.com/uhike`. */
export function azureOrgUrl(input) {
	let v = String(input ?? '').trim().replace(/\/+$/, '');
	if (!v) return null;
	if (!/^https?:\/\//i.test(v)) v = v.includes('.') ? `https://${v}` : `https://dev.azure.com/${v}`;
	try {
		const u = new URL(v);
		// dev.azure.com/<org>/<project>/… → keep only the organisation.
		if (u.hostname === 'dev.azure.com') {
			const org = u.pathname.split('/').filter(Boolean)[0];
			return org ? `https://dev.azure.com/${org}` : null;
		}
		return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
	} catch {
		return null;
	}
}

/** `acme`, `acme.atlassian.net` or a URL: always `https://acme.atlassian.net`. */
export function jiraSiteUrl(input) {
	let v = String(input ?? '').trim().replace(/\/+$/, '');
	if (!v) return null;
	if (!/^https?:\/\//i.test(v)) v = v.includes('.') ? `https://${v}` : `https://${v}.atlassian.net`;
	try {
		const u = new URL(v);
		return `${u.protocol}//${u.host}`;
	} catch {
		return null;
	}
}

/** A description is context for an agent, not a book: past this it is cut. */
const DESCRIPTION_MAX = 8000;

/** Azure stores rich text as HTML: keep the words and the line breaks. */
export function htmlToText(html) {
	return String(html ?? '')
		.replace(/<\s*br\s*\/?>/gi, '\n')
		.replace(/<\s*li[^>]*>/gi, '\n- ')
		.replace(/<\/\s*(p|div|h[1-6]|tr|ul|ol|pre|blockquote)\s*>/gi, '\n')
		.replace(/<[^>]+>/g, '')
		.replace(/&nbsp;/g, ' ')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, '&')
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/** Jira Cloud stores rich text as an Atlassian document: walk it for its text. */
export function adfToText(node) {
	if (!node) return '';
	if (typeof node === 'string') return node;
	if (node.type === 'text') return node.text ?? '';
	if (node.type === 'hardBreak') return '\n';
	if (node.type === 'mention') return node.attrs?.text ?? '';
	const inner = (node.content ?? []).map(adfToText).join('');
	if (node.type === 'listItem') return `- ${inner.trim()}\n`;
	if (['paragraph', 'heading', 'codeBlock', 'blockquote', 'rule'].includes(node.type)) return `${inner}\n\n`;
	return inner;
}

const clean = (text) => {
	const t = String(text ?? '').replace(/\n{3,}/g, '\n\n').trim();
	return t.length > DESCRIPTION_MAX ? `${t.slice(0, DESCRIPTION_MAX)}\n…(description coupée)` : t;
};

/** What the page may know about a connection: everything but the token. */
function publicView(c) {
	if (!c) return { connected: false };
	return {
		connected: true,
		provider: c.provider,
		site: c.site,
		project: c.project || null,
		email: c.email || null,
		user: c.user || null,
		connectedAt: c.connectedAt ?? null,
	};
}

export function createTickets({ file = TICKETS_FILE, fetchImpl = globalThis.fetch } = {}) {
	const load = () => {
		try {
			const c = JSON.parse(fs.readFileSync(file, 'utf8'));
			return c && c.token && c.site ? c : null;
		} catch {
			return null;
		}
	};
	const save = (c) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(c, null, 2), { mode: 0o600 });
		// An existing file keeps its old mode on write: set it explicitly.
		try {
			fs.chmodSync(file, 0o600);
		} catch {
			/* Windows: ACLs, not modes */
		}
	};

	/** One HTTP call to the tracker, with a readable error for every failure. */
	const call = async (c, url, { method = 'GET', body } = {}) => {
		const headers = { Accept: 'application/json' };
		if (c.provider === 'azure') {
			headers.Authorization = `Basic ${Buffer.from(`:${c.token}`).toString('base64')}`;
		} else if (c.email) {
			headers.Authorization = `Basic ${Buffer.from(`${c.email}:${c.token}`).toString('base64')}`;
		} else {
			// Jira Server / Data Center: a personal access token, as a bearer.
			headers.Authorization = `Bearer ${c.token}`;
		}
		if (body) headers['Content-Type'] = 'application/json';
		let res;
		try {
			res = await fetchImpl(url, {
				method,
				headers,
				body: body ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(TIMEOUT_MS),
				redirect: 'manual',
			});
		} catch (e) {
			const why = e?.name === 'TimeoutError' ? 'pas de réponse en 15 s' : (e?.cause?.code ?? e?.message ?? 'réseau');
			return { ok: false, error: `impossible de joindre ${new URL(url).host} (${why})` };
		}
		if (res.status === 401 || res.status === 403) return { ok: false, error: 'accès refusé : vérifie le jeton et ses droits' };
		if (res.status === 404) return { ok: false, error: 'introuvable : vérifie l’adresse et le projet' };
		// Azure answers a bad token with a redirect, or a 203 sign-in page.
		if ((res.status >= 300 && res.status < 400) || res.status === 203) {
			return { ok: false, error: 'accès refusé : vérifie le jeton et ses droits' };
		}
		const text = await res.text();
		let json = null;
		try {
			json = JSON.parse(text);
		} catch {
			/* not JSON */
		}
		if (!res.ok) {
			const msg = json?.message ?? json?.errorMessages?.[0] ?? `erreur ${res.status}`;
			return { ok: false, error: String(msg).slice(0, 300) };
		}
		if (!json) return { ok: false, error: 'réponse inattendue : ce n’est pas une API Azure DevOps ou Jira' };
		return { ok: true, json };
	};

	// ------------------------------------------------------------ Azure DevOps
	const azure = {
		async whoami(c) {
			const r = await call(c, `${c.site}/_apis/connectionData`);
			if (!r.ok) return r;
			const u = r.json.authenticatedUser ?? {};
			return { ok: true, user: u.providerDisplayName ?? u.customDisplayName ?? null };
		},
		async list(c) {
			const project = c.project ? `/${encodeURIComponent(c.project)}` : '';
			const closed = AZURE_CLOSED.map((s) => `'${s}'`).join(', ');
			const query = [
				'SELECT [System.Id] FROM WorkItems',
				'WHERE [System.AssignedTo] = @Me',
				`AND [System.State] NOT IN (${closed})`,
				c.project ? 'AND [System.TeamProject] = @project' : '',
				'ORDER BY [System.ChangedDate] DESC',
			]
				.filter(Boolean)
				.join(' ');
			const w = await call(c, `${c.site}${project}/_apis/wit/wiql?$top=${MAX_TICKETS}&api-version=7.0`, {
				method: 'POST',
				body: { query },
			});
			if (!w.ok) return w;
			const ids = (w.json.workItems ?? []).map((x) => x.id).slice(0, MAX_TICKETS);
			if (!ids.length) return { ok: true, tickets: [] };
			const b = await call(c, `${c.site}/_apis/wit/workitemsbatch?api-version=7.0`, {
				method: 'POST',
				body: {
					ids,
					fields: [
						'System.Id',
						'System.Title',
						'System.State',
						'System.WorkItemType',
						'System.TeamProject',
						'System.ChangedDate',
						'System.IterationPath',
						'Microsoft.VSTS.Common.Priority',
					],
				},
			});
			if (!b.ok) return b;
			const byId = new Map((b.json.value ?? []).map((x) => [x.id, x.fields ?? {}]));
			const tickets = ids
				.filter((id) => byId.has(id))
				.map((id) => {
					const f = byId.get(id);
					const proj = f['System.TeamProject'] ?? c.project ?? '';
					return {
						id: String(id),
						key: `#${id}`,
						title: f['System.Title'] ?? '',
						type: f['System.WorkItemType'] ?? '',
						state: f['System.State'] ?? '',
						stage: stage(f['System.State']),
						priority: f['Microsoft.VSTS.Common.Priority'] != null ? String(f['Microsoft.VSTS.Common.Priority']) : null,
						project: proj,
						sprint: f['System.IterationPath']?.split('\\').slice(1).join(' / ') || null,
						updated: f['System.ChangedDate'] ?? null,
						url: `${c.site}/${encodeURIComponent(proj)}/_workitems/edit/${id}`,
					};
				});
			return { ok: true, tickets };
		},
	};

	azure.detail = async (c, ref) => {
		if (!/^\d+$/.test(String(ref))) return { ok: false, error: 'numéro de ticket invalide' };
		const r = await call(c, `${c.site}/_apis/wit/workitems/${ref}?api-version=7.0`);
		if (!r.ok) return r;
		const f = r.json.fields ?? {};
		const parts = [
			['', f['System.Description']],
			['Étapes de reproduction', f['Microsoft.VSTS.TCM.ReproSteps']],
			['Critères d’acceptation', f['Microsoft.VSTS.Common.AcceptanceCriteria']],
		]
			.map(([title, html]) => [title, htmlToText(html)])
			.filter(([, text]) => text)
			.map(([title, text]) => (title ? `${title} :\n${text}` : text));
		return { ok: true, description: clean(parts.join('\n\n')) };
	};

	// -------------------------------------------------------------------- Jira
	const jira = {
		/** Cloud speaks API 3 with email + token; Server/DC speaks API 2 with a PAT. */
		api: (c) => (c.email ? 3 : 2),
		async whoami(c) {
			const r = await call(c, `${c.site}/rest/api/${jira.api(c)}/myself`);
			if (!r.ok) return r;
			return { ok: true, user: r.json.displayName ?? r.json.name ?? null };
		},
		async list(c) {
			const jql = [
				'assignee = currentUser() AND statusCategory != Done',
				c.project ? `AND project = "${String(c.project).replace(/"/g, '')}"` : '',
				'ORDER BY updated DESC',
			]
				.filter(Boolean)
				.join(' ');
			const fields = 'summary,status,issuetype,priority,updated,project';
			const q = `jql=${encodeURIComponent(jql)}&maxResults=${MAX_TICKETS}&fields=${fields}`;
			// Cloud retired /search for /search/jql; Server/DC only has /search.
			const url = jira.api(c) === 3 ? `${c.site}/rest/api/3/search/jql?${q}` : `${c.site}/rest/api/2/search?${q}`;
			const r = await call(c, url);
			if (!r.ok) return r;
			const tickets = (r.json.issues ?? []).map((i) => {
				const f = i.fields ?? {};
				return {
					id: String(i.id),
					key: i.key,
					title: f.summary ?? '',
					type: f.issuetype?.name ?? '',
					state: f.status?.name ?? '',
					stage: stage(f.status?.name, f.status?.statusCategory?.key),
					priority: f.priority?.name ?? null,
					project: f.project?.name ?? f.project?.key ?? '',
					sprint: null,
					updated: f.updated ?? null,
					url: `${c.site}/browse/${i.key}`,
				};
			});
			return { ok: true, tickets };
		},
	};

	jira.detail = async (c, ref) => {
		if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(String(ref))) return { ok: false, error: 'clé de ticket invalide' };
		const r = await call(c, `${c.site}/rest/api/${jira.api(c)}/issue/${ref}?fields=description`);
		if (!r.ok) return r;
		const d = r.json.fields?.description;
		return { ok: true, description: clean(typeof d === 'string' ? d : adfToText(d)) };
	};

	const driver = (c) => (c.provider === 'azure' ? azure : jira);

	return {
		status() {
			return { ok: true, ...publicView(load()) };
		},

		/** Checks the credentials against the tracker before keeping them. */
		async connect(input = {}) {
			const provider = input.provider === 'jira' ? 'jira' : input.provider === 'azure' ? 'azure' : null;
			if (!provider) return { ok: false, error: 'choisis Azure DevOps ou Jira' };
			const site = provider === 'azure' ? azureOrgUrl(input.site) : jiraSiteUrl(input.site);
			if (!site) return { ok: false, error: provider === 'azure' ? 'organisation invalide' : 'adresse Jira invalide' };
			const token = String(input.token ?? '').trim();
			if (!token) return { ok: false, error: 'le jeton est obligatoire' };
			const c = {
				provider,
				site,
				project: String(input.project ?? '').trim(),
				email: provider === 'jira' ? String(input.email ?? '').trim() : '',
				token,
			};
			const who = await driver(c).whoami(c);
			if (!who.ok) return who;
			// The project too, if one was named: a typo should fail here, not later.
			const probe = await driver(c).list(c);
			if (!probe.ok) return probe;
			save({ ...c, user: who.user, connectedAt: Date.now() });
			return { ok: true, ...publicView(load()), tickets: probe.tickets };
		},

		disconnect() {
			try {
				fs.rmSync(file, { force: true });
			} catch {
				/* already gone */
			}
			return { ok: true, connected: false };
		},

		/** One ticket's description, to brief the agents who will work on it. */
		async detail(ref) {
			const c = load();
			if (!c) return { ok: false, connected: false, error: 'aucune connexion' };
			return driver(c).detail(c, ref);
		},

		async list() {
			const c = load();
			if (!c) return { ok: false, connected: false, error: 'aucune connexion' };
			const r = await driver(c).list(c);
			return r.ok ? { ok: true, connected: true, tickets: r.tickets, fetchedAt: Date.now() } : { ...r, connected: true };
		},
	};
}
