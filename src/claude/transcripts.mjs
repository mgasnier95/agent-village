/**
 * Transcript reader — the only module that knows the .jsonl format.
 *
 * Claude Code writes every session to ~/.claude/projects/. This module turns
 * those files into agent state. It is a pure reader: no process, no network,
 * no side effect beyond an in-memory cache.
 *
 * The format is an implementation detail of Claude Code, not a public API
 * (RFC §3.3). Everything here therefore tolerates the unexpected: a truncated
 * line, an unknown entry type, a missing field, a `content` that is a string
 * where an array was expected. Nothing in this file may throw on bad input —
 * a malformed transcript must degrade to a less precise state, never to a
 * crash that takes the village down.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

/** Transcripts reach megabytes; only the tail is ever relevant. */
export const TAIL_BYTES = 256 * 1024;
/** No file activity for this long and the agent is no longer thinking. */
export const IDLE_MS = 45_000;
/** A subagent silent this long has finished rather than paused. */
export const DONE_MS = 120_000;

/** filePath -> { mtimeMs, size, value } */
const cache = new Map();

function statSafe(file) {
	try {
		return fs.statSync(file);
	} catch {
		return null;
	}
}

/**
 * Read the last `bytes` of a file.
 *
 * The first line of the window is almost always cut mid-JSON, and may even cut
 * a multi-byte UTF-8 sequence, so it is dropped outright unless we happen to
 * have the whole file.
 */
export function readTail(file, bytes = TAIL_BYTES) {
	let fd;
	try {
		fd = fs.openSync(file, 'r');
	} catch {
		return '';
	}
	try {
		const { size } = fs.fstatSync(fd);
		const start = Math.max(0, size - bytes);
		const len = size - start;
		if (len <= 0) return '';
		const buf = Buffer.allocUnsafe(len);
		fs.readSync(fd, buf, 0, len, start);
		const text = buf.toString('utf8');
		if (start === 0) return text;
		const nl = text.indexOf('\n');
		return nl === -1 ? '' : text.slice(nl + 1);
	} catch {
		return '';
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			/* ignore */
		}
	}
}

/** Parse JSONL, silently skipping anything unparseable. */
export function parseLines(text) {
	const out = [];
	for (const line of String(text).split('\n')) {
		if (!line.trim()) continue;
		try {
			const o = JSON.parse(line);
			if (o && typeof o === 'object') out.push(o);
		} catch {
			/* a truncated or corrupt line is not an error, it is expected */
		}
	}
	return out;
}

const basename = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() ?? String(p);
const clip = (s, n) => {
	const t = String(s ?? '').replace(/\s+/g, ' ').trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * A short human label for what an agent is doing right now.
 *
 * The village must be readable without reading sentences, so this favours the
 * most concrete identifier available: a filename over a path, a description
 * over a command.
 */
export function shortLabel(name, input = {}) {
	const i = input ?? {};
	switch (name) {
		case 'Bash':
			return clip(i.description || i.command || 'shell', 48);
		case 'Read':
		case 'Write':
		case 'NotebookEdit':
		case 'Edit':
			return i.file_path ? basename(i.file_path) : name;
		case 'Grep':
		case 'Glob':
			return clip(i.pattern ?? name, 32);
		case 'Agent':
			return clip(i.name || i.description || 'sous-agent', 40);
		case 'SendMessage':
			return `→ ${clip(i.to ?? '?', 24)}`;
		case 'WebSearch':
			return clip(i.query ?? name, 40);
		case 'WebFetch':
			return clip(i.url ?? name, 40);
		case 'Skill':
			return clip(i.skill ?? name, 32);
		case 'AskUserQuestion':
			return 'attend ta réponse';
		case 'TaskCreate':
		case 'TaskUpdate':
			return 'todo';
		default:
			return String(name ?? 'outil');
	}
}

/** Label for a pending AskUserQuestion, built from the question headers. */
function questionLabel(input) {
	const qs = Array.isArray(input?.questions) ? input.questions : [];
	const headers = qs.map((q) => q?.header).filter(Boolean);
	if (headers.length) return clip(headers.join(' · '), 60);
	if (qs[0]?.question) return clip(qs[0].question, 60);
	return 'attend ta réponse';
}

/**
 * Fold a list of entries into everything we know about the agent.
 *
 * Pairing note: a tool_result always follows its tool_use in the file, so a
 * tool_use visible in the tail window has its result in the same window —
 * unless it is genuinely still pending. A result whose call fell outside the
 * window is simply an id we never saw, which is harmless.
 */
export function digest(entries) {
	const uses = new Map();
	const results = new Set();
	const toolCounts = Object.create(null);
	let title = null;
	let lastPrompt = null;
	let cwd = null;
	let gitBranch = null;
	let model = null;
	let lastTimestamp = null;
	let lastText = null;
	let turns = 0;
	/*
	 * Has the last turn ended? An assistant message carrying
	 * `stop_reason: end_turn` says so, and Claude Code follows it with a
	 * `system/turn_duration` entry; anything from the user side (a new prompt,
	 * a tool result) reopens it. This is what lets the daemon tell a manager
	 * "your dev has finished" without waiting out the 45 s idle threshold.
	 */
	let turnEnded = false;

	for (const e of entries) {
		if (e.type === 'ai-title' && e.aiTitle) title = e.aiTitle;
		if (e.type === 'last-prompt' && e.lastPrompt) lastPrompt = e.lastPrompt;
		if (typeof e.cwd === 'string') cwd = e.cwd;
		if (typeof e.gitBranch === 'string') gitBranch = e.gitBranch;
		if (typeof e.timestamp === 'string') lastTimestamp = e.timestamp;
		if (e.type === 'assistant') turns++;
		if (e.type === 'system' && e.subtype === 'turn_duration') turnEnded = true;
		if (e.type === 'user') turnEnded = false;
		if (e.type === 'assistant' && e.message && typeof e.message === 'object') {
			turnEnded = e.message.stop_reason === 'end_turn';
		}

		const m = e.message;
		if (!m || typeof m !== 'object') continue;
		if (typeof m.model === 'string') model = m.model;

		const content = m.content;
		if (typeof content === 'string') {
			if (e.type === 'user' && !e.isMeta) lastPrompt = content;
			continue;
		}
		if (!Array.isArray(content)) continue;

		for (const b of content) {
			if (!b || typeof b !== 'object') continue;
			if (b.type === 'tool_use' && b.id) {
				uses.set(b.id, { id: b.id, name: b.name, input: b.input, timestamp: e.timestamp });
				toolCounts[b.name] = (toolCounts[b.name] ?? 0) + 1;
			} else if (b.type === 'tool_result' && b.tool_use_id) {
				results.add(b.tool_use_id);
			} else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
				lastText = b.text;
			}
		}
	}

	const pending = [];
	for (const [id, u] of uses) if (!results.has(id)) pending.push(u);

	return {
		title,
		lastPrompt,
		cwd,
		gitBranch,
		model,
		lastTimestamp,
		lastText,
		turns,
		turnEnded: turnEnded && pending.length === 0,
		toolCounts,
		pending,
		toolUseCount: uses.size,
		toolResultCount: results.size,
	};
}

/**
 * Derive the displayed state.
 *
 * `blockedByPty` comes from the terminal stream, not from here: a permission
 * prompt is an interface interaction and leaves no exploitable trace in the
 * transcript before it is answered (RFC §3.5).
 */
export function deriveState({ pending = [], ageMs = 0, isSubagent = false, blockedByPty = false }) {
	if (blockedByPty) return 'blocked';
	if (pending.some((p) => p?.name === 'AskUserQuestion')) return 'blocked';
	if (pending.length > 0) return 'working';
	if (isSubagent && ageMs > DONE_MS) return 'done';
	if (ageMs > IDLE_MS) return 'idle';
	return 'thinking';
}

/** The blocker to surface, if any. `hash` exists to deduplicate alerts. */
export function deriveBlocker({ pending = [], blockedByPty = false, agentId = '' }) {
	const ask = pending.find((p) => p?.name === 'AskUserQuestion');
	if (ask) {
		const label = questionLabel(ask.input);
		return { kind: 'question', label, hash: `${agentId}:question:${label}` };
	}
	if (blockedByPty) {
		const label = typeof blockedByPty === 'string' ? blockedByPty : 'demande une autorisation';
		return { kind: 'permission', label, hash: `${agentId}:permission:${label}` };
	}
	return null;
}

/** The current action label: the pending call, else the most recent one. */
export function deriveAction(d) {
	const p = d.pending[d.pending.length - 1];
	if (p) return shortLabel(p.name, p.input);
	if (d.lastText) return clip(d.lastText, 48);
	return '';
}

/**
 * Read one transcript and return its derived state.
 *
 * Cached on (mtime, size): an untouched file is never re-parsed.
 */
export function readAgent(file, { isSubagent = false, blockedByPty = false, now = Date.now() } = {}) {
	const st = statSafe(file);
	if (!st) return null;

	const hit = cache.get(file);
	let d;
	if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
		d = hit.value;
	} else {
		d = digest(parseLines(readTail(file)));
		cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value: d });
	}

	const ageMs = Math.max(0, now - st.mtimeMs);
	const agentId = basename(file).replace(/\.jsonl$/, '');
	return {
		...d,
		file,
		agentId,
		ageMs,
		isSubagent,
		state: deriveState({ pending: d.pending, ageMs, isSubagent, blockedByPty }),
		blocker: deriveBlocker({ pending: d.pending, blockedByPty, agentId }),
		action: deriveAction(d),
	};
}

export function clearCache() {
	cache.clear();
}

/**
 * Locate a session's files by uuid.
 *
 * Deliberately a search by filename rather than a derivation from the working
 * directory: the project folder name is an undocumented encoding of the path,
 * and its drive-letter case is carried over verbatim from the cwd, so the same
 * project can end up under two different folders (RFC §3.4).
 */
export function findSessionFiles(sessionId, projectsDir = PROJECTS_DIR) {
	let dirs;
	try {
		dirs = fs.readdirSync(projectsDir);
	} catch {
		return null;
	}
	for (const d of dirs) {
		const transcript = path.join(projectsDir, d, `${sessionId}.jsonl`);
		if (!fs.existsSync(transcript)) continue;
		const subagentsDir = path.join(projectsDir, d, sessionId, 'subagents');
		return {
			transcript,
			subagentsDir: fs.existsSync(subagentsDir) ? subagentsDir : null,
			projectDir: path.join(projectsDir, d),
		};
	}
	return null;
}

/**
 * Enumerate every session on the machine, newest first.
 *
 * `sinceMs` bounds the scan: a machine accumulates months of sessions and the
 * village only cares about recent ones. Ordering is by file mtime, which is
 * also what decides liveness.
 */
export function listSessions({ projectsDir = PROJECTS_DIR, sinceMs = 7 * 24 * 3600_000, now = Date.now() } = {}) {
	const out = [];
	let dirs;
	try {
		dirs = fs.readdirSync(projectsDir);
	} catch {
		return out;
	}
	for (const d of dirs) {
		const projectDir = path.join(projectsDir, d);
		let names;
		try {
			if (!fs.statSync(projectDir).isDirectory()) continue;
			names = fs.readdirSync(projectDir);
		} catch {
			continue;
		}
		for (const f of names) {
			if (!f.endsWith('.jsonl')) continue;
			const file = path.join(projectDir, f);
			const st = statSafe(file);
			if (!st || now - st.mtimeMs > sinceMs) continue;
			const sessionId = f.replace(/\.jsonl$/, '');
			const subagentsDir = path.join(projectDir, sessionId, 'subagents');
			out.push({
				sessionId,
				file,
				projectSlug: d,
				projectDir,
				subagentsDir: fs.existsSync(subagentsDir) ? subagentsDir : null,
				mtimeMs: st.mtimeMs,
			});
		}
	}
	return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Identity of a subagent. The .meta.json is authoritative; the .jsonl is state. */
export function readSubagentMeta(metaFile) {
	try {
		const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
		return {
			name: m.name ?? m.agentType ?? basename(metaFile),
			description: m.description ?? '',
			agentType: m.customAgentType ?? m.agentType ?? 'agent',
			model: m.model ?? 'unknown',
			color: m.color ?? null,
			teamName: m.teamName ?? null,
			spawnDepth: Number.isFinite(m.spawnDepth) ? m.spawnDepth : 0,
		};
	} catch {
		return null;
	}
}

/** Full picture for one session: the manager and the team around it. */
export function readSession(sessionId, opts = {}) {
	const files = findSessionFiles(sessionId, opts.projectsDir);
	if (!files) return null;

	const manager = readAgent(files.transcript, {
		isSubagent: false,
		blockedByPty: opts.blockedByPty ?? false,
		now: opts.now,
	});
	if (!manager) return null;

	const subagents = [];
	if (files.subagentsDir) {
		let names;
		try {
			names = fs.readdirSync(files.subagentsDir);
		} catch {
			names = [];
		}
		for (const f of names) {
			if (!f.endsWith('.jsonl')) continue;
			const jsonl = path.join(files.subagentsDir, f);
			const metaFile = jsonl.replace(/\.jsonl$/, '.meta.json');
			const state = readAgent(jsonl, { isSubagent: true, now: opts.now });
			if (!state) continue;
			// A subagent appears as soon as its .meta.json is written, before it
			// has taken a single action.
			subagents.push({ ...state, ...(readSubagentMeta(metaFile) ?? {}) });
		}
	}

	return { sessionId, ...manager, subagents };
}
