#!/usr/bin/env node
/**
 * The manager's MCP server (rfc-societes-multi-projets §4).
 *
 * Claude Code starts this over stdio for a mission's manager. It is a thin
 * relay: every tool call becomes one POST to the daemon's own API, which owns
 * the PTYs, the worktrees and the database. Nothing is decided here.
 *
 * Hand-written JSON-RPC rather than the MCP SDK: the protocol surface a tool
 * server needs is four methods over newline-delimited JSON, and the SDK would
 * be the project's first new dependency since L0 (milestones.md, DoD 2).
 *
 * The mission is fixed by the environment (`VILLAGE_MISSION`), not by an
 * argument the model could change: a manager acts on its own mission only.
 */
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const PROTOCOL_VERSION = '2025-06-18';

export const TOOLS = [
	{
		name: 'list_projects',
		description:
			'Liste les projets de la société : ceux de la mission (avec leur dossier) et ceux qui peuvent y entrer, et dit lesquels ont déjà un dev.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
	},
	{
		name: 'hire_dev',
		description:
			'Embauche le dev d’un projet (un seul par projet) et lui donne sa première tâche. Le dev est une vraie session Claude qui travaille dans le dossier du projet. Un projet de la société absent de la mission y est ajouté.',
		inputSchema: {
			type: 'object',
			properties: {
				project: { type: 'string', description: 'Le projet : son dossier dans la mission (ex. « front »), son nom, ou son id.' },
				task: { type: 'string', description: 'La tâche, précise et autonome : ce qu’il faut faire, les contraintes, comment vérifier.' },
			},
			required: ['project', 'task'],
			additionalProperties: false,
		},
	},
	{
		name: 'message_dev',
		description:
			'Envoie un message au dev d’un projet, dans son terminal, préfixé par [manager]. S’il est en train de travailler, le message est mis en file par sa session.',
		inputSchema: {
			type: 'object',
			properties: {
				project: { type: 'string', description: 'Le projet du dev : dossier, nom ou id.' },
				text: { type: 'string', description: 'Le message.' },
			},
			required: ['project', 'text'],
			additionalProperties: false,
		},
	},
	{
		name: 'devs_status',
		description:
			'L’état de chaque dev de la mission : au travail, bloqué, tour terminé, avec sa dernière action et le début de sa dernière réponse.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
	},
];

const TYPES = {
	list_projects: 'mission:projects',
	hire_dev: 'mission:hireDev',
	message_dev: 'mission:messageDev',
	devs_status: 'mission:devs',
};

/** One JSON-RPC request in, one response out (or none, for a notification). */
export function createHandler({ send, missionId }) {
	return async function handle(req) {
		const id = req?.id;
		const isNotification = id === undefined || id === null;
		const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
		const fail = (code, message) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message } });

		switch (req?.method) {
			case 'initialize':
				return reply({
					protocolVersion: req.params?.protocolVersion ?? PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: 'village', version: '0.1.0' },
					instructions:
						'Outils du village pour coordonner une mission multi-projets : un dev par projet, embauché avec hire_dev.',
				});
			case 'ping':
				return reply({});
			case 'tools/list':
				return reply({ tools: TOOLS });
			case 'tools/call': {
				const name = req.params?.name;
				const type = TYPES[name];
				if (!type) return fail(-32602, `outil inconnu : ${name}`);
				let r;
				try {
					r = await send({ ...(req.params?.arguments ?? {}), type, missionId });
				} catch (e) {
					r = { ok: false, error: `daemon injoignable : ${e?.message ?? e}` };
				}
				const { ok, error, ...rest } = r ?? { ok: false, error: 'pas de réponse' };
				const text = ok
					? rest.text ?? JSON.stringify(rest, null, 2)
					: `Erreur : ${error ?? 'échec'}${rest.devId ? ` (dev existant : ${rest.devId})` : ''}`;
				return reply({ content: [{ type: 'text', text }], isError: !ok });
			}
			default:
				if (typeof req?.method === 'string' && req.method.startsWith('notifications/')) return null;
				return fail(-32601, `méthode inconnue : ${req?.method}`);
		}
	};
}

/** POST to the daemon, as the page would. Origin is required on writes. */
export function daemonSender(port) {
	return async (msg) => {
		const res = await fetch(`http://127.0.0.1:${port}/api/send`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
			body: JSON.stringify(msg),
			signal: AbortSignal.timeout(60_000),
		});
		return res.json();
	};
}

export function serve({ input = process.stdin, output = process.stdout, handle }) {
	const rl = readline.createInterface({ input, crlfDelay: Infinity });
	rl.on('line', async (line) => {
		if (!line.trim()) return;
		let req;
		try {
			req = JSON.parse(line);
		} catch {
			output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalide' } })}\n`);
			return;
		}
		const res = await handle(req);
		if (res) output.write(`${JSON.stringify(res)}\n`);
	});
	return rl;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const port = process.env.VILLAGE_PORT;
	const missionId = process.env.VILLAGE_MISSION;
	if (!port || !missionId) {
		process.stderr.write('village-mcp : VILLAGE_PORT et VILLAGE_MISSION sont requis\n');
		process.exit(2);
	}
	serve({ handle: createHandler({ send: daemonSender(port), missionId }) });
}
