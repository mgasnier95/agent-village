/**
 * The manager's MCP server (rfc-societes-multi-projets §4), driven the way
 * Claude Code drives it: a child process, newline-delimited JSON-RPC on stdio.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { MCP_SERVER } from '../src/model/missions.mjs';
import { createHandler, TOOLS } from '../src/mcp/village-mcp.mjs';

test('the handler answers the handshake and lists the four tools', async () => {
	const handle = createHandler({ send: async () => ({ ok: true }), missionId: 'mi' });
	const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
	assert.equal(init.result.protocolVersion, '2025-03-26', 'the client’s version is echoed');
	assert.deepEqual(init.result.capabilities, { tools: {} });
	assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
	const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
	assert.deepEqual(
		list.result.tools.map((t) => t.name),
		['list_projects', 'hire_dev', 'message_dev', 'devs_status'],
	);
	for (const t of TOOLS) assert.equal(t.inputSchema.type, 'object');
	const unknown = await handle({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
	assert.equal(unknown.error.code, -32601);
});

test('a tool call becomes one daemon message, on the server’s own mission', async () => {
	const seen = [];
	const handle = createHandler({
		send: async (m) => (seen.push(m), { ok: true, text: 'embauché' }),
		missionId: 'mission-42',
	});
	const r = await handle({
		jsonrpc: '2.0',
		id: 7,
		method: 'tools/call',
		// A missionId in the arguments must not redirect the call.
		params: { name: 'hire_dev', arguments: { project: 'api', task: 'ajoute /orders', missionId: 'autre' } },
	});
	assert.deepEqual(seen, [{ project: 'api', task: 'ajoute /orders', missionId: 'mission-42', type: 'mission:hireDev' }]);
	assert.deepEqual(r.result, { content: [{ type: 'text', text: 'embauché' }], isError: false });
});

test('a refusal comes back as a tool error the model can read', async () => {
	const handle = createHandler({
		send: async () => ({ ok: false, error: 'un dev travaille déjà sur « api »', devId: 'd1' }),
		missionId: 'mi',
	});
	const r = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hire_dev', arguments: {} } });
	assert.equal(r.result.isError, true);
	assert.match(r.result.content[0].text, /déjà sur « api ».*d1/);

	const down = createHandler({ send: async () => { throw new Error('ECONNREFUSED'); }, missionId: 'mi' });
	const r2 = await down({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'devs_status' } });
	assert.match(r2.result.content[0].text, /daemon injoignable/);
});

test('the real server process relays to the daemon API over HTTP', async () => {
	const received = [];
	const daemon = http.createServer((req, res) => {
		let body = '';
		req.on('data', (c) => (body += c));
		req.on('end', () => {
			received.push({ url: req.url, origin: req.headers.origin, body: JSON.parse(body) });
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify({ ok: true, text: 'Projets de la société : …' }));
		});
	});
	await new Promise((r) => daemon.listen(0, '127.0.0.1', r));
	const port = daemon.address().port;

	const child = spawn(process.execPath, [MCP_SERVER], {
		env: { ...process.env, VILLAGE_PORT: String(port), VILLAGE_MISSION: 'mi-real' },
		stdio: ['pipe', 'pipe', 'inherit'],
	});
	const lines = readline.createInterface({ input: child.stdout });
	const replies = [];
	lines.on('line', (l) => replies.push(JSON.parse(l)));
	const next = async (n) => {
		for (let i = 0; i < 200 && replies.length < n; i++) await new Promise((r) => setTimeout(r, 20));
		return replies[n - 1];
	};

	try {
		child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
		assert.equal((await next(1)).result.serverInfo.name, 'village');
		child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } })}\n`);
		const call = await next(2);
		assert.equal(call.result.content[0].text, 'Projets de la société : …');
		assert.equal(received[0].url, '/api/send');
		assert.equal(received[0].origin, `http://127.0.0.1:${port}`, 'writes need an Origin the daemon admits');
		assert.deepEqual(received[0].body, { type: 'mission:projects', missionId: 'mi-real' });
	} finally {
		child.kill();
		daemon.close();
	}
});
