/**
 * HTTP + Server-Sent Events, bound to 127.0.0.1 only.
 *
 * Deviation from RFC §3.9, which specified WebSocket: the real-time channel is
 * SSE for server→client plus POST for client→server. Reasons, in order of
 * weight — no frame-encoding code to write and get wrong, automatic
 * reconnection handled by the browser, and no new dependency. The cost is one
 * HTTP round trip per client message, which is irrelevant over loopback.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { admit } from './security.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The frontend is an Angular build, so what gets served is compiler output,
 * not source. The zero-build property the `public/` directory used to give is
 * gone — that is the price of the framework, recorded in RFC §4.
 */
const PUBLIC = path.resolve(HERE, '..', '..', 'ui', 'dist', 'agent-village-ui', 'browser');
const INDEX = path.join(PUBLIC, 'index.html');

/** A missing build is a build step nobody ran, so say exactly that. */
export function frontendBuilt() {
	return fs.existsSync(INDEX);
}

/**
 * A fingerprint of the built frontend, so a rebuild can be noticed.
 *
 * `npm start` runs `ng build --watch`, which rewrites `dist/` while the open
 * tab keeps running the JavaScript it loaded minutes ago. Every fix then looks
 * like it did not work — which is exactly how "le bouton diff ne fonctionne
 * pas" survived three rounds of it actually being fixed. No-store caching does
 * not help: it only matters once someone reloads, and nobody thinks to.
 */
export function buildStamp() {
	try {
		let stamp = 0;
		for (const f of fs.readdirSync(PUBLIC)) {
			if (!/\.(js|css|html)$/.test(f)) continue;
			const st = fs.statSync(path.join(PUBLIC, f));
			if (st.mtimeMs > stamp) stamp = st.mtimeMs;
		}
		return stamp;
	} catch {
		return 0;
	}
}

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.woff2': 'font/woff2',
	'.map': 'application/json',
};

export function createServer({ port, onMessage, onUpload, getWorld, getBacklog, uploadMax = 25 * 1024 * 1024 }) {
	/** @type {Set<import('node:http').ServerResponse>} */
	const clients = new Set();

	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
		const p = url.pathname;

		// Static assets: a navigation, so Origin is legitimately absent. The
		// Host check still applies.
		if (req.method === 'GET' && !p.startsWith('/api/')) {
			const refusal = admit(req, { port, requireOrigin: false });
			if (refusal) return send(res, refusal.status, refusal.message);
			return serveStatic(p, req, res);
		}

		const refusal = admit(req, { port });
		if (refusal) return send(res, refusal.status, refusal.message);

		if (req.method === 'GET' && p === '/api/stream')
			return openStream(req, res, clients, getWorld, getBacklog);
		if (req.method === 'GET' && p === '/api/world') {
			return sendJson(res, 200, getWorld());
		}
		if (req.method === 'POST' && p === '/api/send') {
			return readJson(req, (err, body) => {
				if (err) return send(res, 400, 'bad json');
				Promise.resolve(onMessage(body))
					.then((r) => sendJson(res, 200, r ?? { ok: true }))
					.catch((e) => sendJson(res, 500, { error: String(e?.message ?? e) }));
			});
		}
		/*
		 * A file, as raw bytes: a screenshot base64'd into a JSON message would
		 * blow the message cap and cost a third more. The name rides in the
		 * query; what reaches the disk is decided by the daemon, not by it.
		 */
		if (req.method === 'POST' && p === '/api/upload' && onUpload) {
			return readRaw(req, uploadMax, (err, buf) => {
				if (err) return sendJson(res, err.message === 'too large' ? 413 : 400, { ok: false, error: err.message === 'too large' ? 'fichier trop lourd (25 Mo max)' : 'envoi interrompu' });
				Promise.resolve(onUpload(url.searchParams.get('name') ?? '', buf))
					.then((r) => sendJson(res, 200, r))
					.catch((e) => sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }));
			});
		}
		return send(res, 404, 'not found');
	});

	return {
		server,
		clients,
		listen: () =>
			new Promise((resolve) => {
				// 127.0.0.1 explicitly. Never 0.0.0.0: transcripts and repository
				// contents must not become reachable from the network.
				server.listen(port, '127.0.0.1', resolve);
			}),
		close: () => {
			for (const c of clients) {
				try {
					c.end();
				} catch {
					/* ignore */
				}
			}
			clients.clear();
			return new Promise((resolve) => server.close(resolve));
		},
		/** Push an event to every attached page. */
		broadcast(event, data) {
			const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
			for (const c of clients) {
				try {
					c.write(payload);
				} catch {
					clients.delete(c);
				}
			}
		},
	};
}

function openStream(req, res, clients, getWorld, getBacklog) {
	res.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache, no-transform',
		Connection: 'keep-alive',
		'X-Accel-Buffering': 'no',
	});
	res.write(': connected\n\n');
	res.write(`event: world\ndata: ${JSON.stringify(getWorld())}\n\n`);
	clients.add(res);

	// Some proxies and the browser itself drop an idle stream; a comment every
	// 20s keeps it alive without polluting the event log.
	const ka = setInterval(() => {
		try {
			res.write(': ka\n\n');
		} catch {
			/* handled by close */
		}
	}, 20_000);

	req.on('close', () => {
		clearInterval(ka);
		clients.delete(res);
	});
}

function serveStatic(pathname, req, res) {
	if (!frontendBuilt()) {
		return send(
			res,
			503,
			"Le frontend n'est pas construit.\n\n" +
				'  npm run build:ui\n\n' +
				"puis recharge la page. Le daemon tourne, c'est seulement l'interface qui manque.\n",
		);
	}

	const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
	const file = path.resolve(PUBLIC, rel);
	// Containment: a resolved path outside PUBLIC is a traversal attempt.
	if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'forbidden');

	fs.readFile(file, (err, buf) => {
		/*
		 * A missing file is a client-side route only if it looks like one: no
		 * extension, and a browser asking for HTML. Falling back on everything
		 * would answer 200 with the shell for `/package.json` — the containment
		 * check above still holds, so nothing leaks, but claiming to have served
		 * a file that does not exist hides real 404s and broke the traversal
		 * test that says so.
		 */
		if (err) {
			const navigation =
				!path.extname(rel) && String(req.headers.accept ?? '').includes('text/html');
			return navigation ? serveIndex(res) : send(res, 404, 'not found');
		}
		res.writeHead(200, {
			'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
			// No caching: a stale bundle after a rebuild looks like the new code
			// silently not working, which costs far more than the bytes saved.
			'Cache-Control': 'no-store',
		});
		res.end(buf);
	});
}

function serveIndex(res) {
	fs.readFile(INDEX, (err, buf) => {
		if (err) return send(res, 404, 'not found');
		res.writeHead(200, {
			'Content-Type': MIME['.html'],
			'Cache-Control': 'no-store',
		});
		res.end(buf);
	});
}

function readRaw(req, max, cb) {
	const chunks = [];
	let size = 0;
	let failed = false;
	req.on('data', (d) => {
		if (failed) return;
		size += d.length;
		if (size > max) {
			failed = true;
			// Answer first: destroying the socket would leave the page with a
			// network error instead of the reason.
			req.pause();
			cb(new Error('too large'));
			return;
		}
		chunks.push(d);
	});
	req.on('end', () => {
		if (!failed) cb(null, Buffer.concat(chunks));
	});
	req.on('error', (e) => {
		if (!failed) {
			failed = true;
			cb(e);
		}
	});
}

function readJson(req, cb) {
	let body = '';
	let tooBig = false;
	req.on('data', (d) => {
		body += d;
		if (body.length > 1_000_000) {
			tooBig = true;
			req.destroy();
		}
	});
	req.on('end', () => {
		if (tooBig) return cb(new Error('too large'));
		try {
			cb(null, body ? JSON.parse(body) : {});
		} catch (e) {
			cb(e);
		}
	});
	req.on('error', (e) => cb(e));
}

function send(res, status, message) {
	res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
	res.end(message);
}

function sendJson(res, status, data) {
	const body = JSON.stringify(data);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(body),
	});
	res.end(body);
}
