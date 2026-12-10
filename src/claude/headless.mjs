/**
 * One-shot Claude runs, for the text the village proposes and the user then
 * validates: a commit message, a pull request.
 *
 * `claude -p`, not a session in a PTY: there is nobody to talk to, only an
 * answer to read. Three choices matter:
 *
 * - The prompt goes on stdin. A diff can be long, and an argument list has a
 *   size limit that a pipe does not.
 * - `--no-session-persistence`: no transcript, so the run never shows up in
 *   the village as a stray agent.
 * - The environment is sanitised exactly like a hired session's
 *   (`sanitizedEnv`), for the same reason.
 */
import { spawn } from 'node:child_process';
import { resolveClaudeBin, sanitizedEnv } from './session.mjs';

/**
 * Run `claude -p` in `cwd` and return its final answer as text.
 * Never rejects: `{ ok: false, error }` on any failure.
 */
export function runHeadless({
	prompt,
	cwd,
	allowedTools = [],
	disallowedTools = [],
	addDirs = [],
	model = '',
	timeoutMs = 5 * 60_000,
	bin = resolveClaudeBin(),
}) {
	const args = ['-p', '--output-format', 'json', '--no-session-persistence', '--permission-mode', 'default'];
	if (model) args.push('--model', model);
	// Variadic options, each closed by the next flag: the prompt is on stdin.
	if (addDirs.length) args.push('--add-dir', ...addDirs);
	if (allowedTools.length) args.push('--allowedTools', ...allowedTools);
	if (disallowedTools.length) args.push('--disallowedTools', ...disallowedTools);

	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(bin, args, { cwd, env: sanitizedEnv().env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
		} catch (e) {
			resolve({ ok: false, error: `claude introuvable : ${e?.message ?? e}` });
			return;
		}
		let out = '';
		let err = '';
		let done = false;
		const finish = (r) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(r);
		};
		const timer = setTimeout(() => {
			child.kill();
			finish({ ok: false, error: `claude n’a pas répondu en ${Math.round(timeoutMs / 1000)} s` });
		}, timeoutMs);
		child.stdout.on('data', (d) => (out += d));
		child.stderr.on('data', (d) => (err += d));
		child.on('error', (e) => finish({ ok: false, error: `claude introuvable : ${e?.message ?? e}` }));
		child.on('close', (code) => {
			let parsed = null;
			try {
				parsed = JSON.parse(out);
			} catch {
				/* not JSON: reported below */
			}
			if (parsed && typeof parsed.result === 'string' && !parsed.is_error) {
				finish({ ok: true, text: parsed.result });
				return;
			}
			const why = (parsed?.result || err || out || `code ${code}`).toString().trim().slice(0, 400);
			finish({ ok: false, error: `claude a échoué : ${why}` });
		});
		child.stdin.on('error', () => {});
		child.stdin.end(String(prompt ?? ''));
	});
}

/**
 * The JSON object an answer was asked to be, even when it came wrapped in a
 * sentence or a ```json fence.
 */
export function extractJson(text) {
	const s = String(text ?? '');
	const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(s);
	const candidates = [fenced?.[1], s];
	for (const c of candidates) {
		if (!c) continue;
		const start = c.indexOf('{');
		const end = c.lastIndexOf('}');
		if (start < 0 || end <= start) continue;
		try {
			return JSON.parse(c.slice(start, end + 1));
		} catch {
			/* try the next */
		}
	}
	return null;
}
