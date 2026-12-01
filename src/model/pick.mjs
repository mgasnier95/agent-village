/**
 * Choosing a folder with the system's own dialog.
 *
 * A browser cannot hand a page the absolute path of a folder — `<input
 * type="file" webkitdirectory>` gives file names, never where they live. The
 * daemon runs on the same machine, so it opens the native picker itself and
 * returns the path the user chose.
 *
 * Asynchronous on purpose: the dialog stays open as long as the user likes,
 * and a blocking call would freeze every other request meanwhile.
 */
import { spawn } from 'node:child_process';

function command() {
	switch (process.platform) {
		case 'darwin':
			return [
				'osascript',
				[
					'-e',
					'POSIX path of (choose folder with prompt "Choisir le dossier du projet")',
				],
			];
		case 'win32':
			return [
				'powershell.exe',
				[
					'-NoProfile',
					'-STA',
					'-Command',
					[
						'Add-Type -AssemblyName System.Windows.Forms;',
						'$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
						'$d.Description = "Choisir le dossier du projet";',
						'if ($d.ShowDialog() -eq "OK") { [Console]::Out.Write($d.SelectedPath) }',
					].join(' '),
				],
			];
		default:
			return ['zenity', ['--file-selection', '--directory', '--title=Choisir le dossier du projet']];
	}
}

/** Resolves to `{ ok, path }`, `{ ok: true, cancelled: true }`, or an error. */
export function pickFolder() {
	const [bin, args] = command();
	return new Promise((resolve) => {
		let out = '';
		let err = '';
		let child;
		try {
			child = spawn(bin, args, { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (e) {
			resolve({ ok: false, error: `sélecteur indisponible : ${e.message}` });
			return;
		}
		child.stdout.on('data', (d) => (out += d));
		child.stderr.on('data', (d) => (err += d));
		child.on('error', () =>
			resolve({ ok: false, error: `sélecteur indisponible (${bin} introuvable) — colle le chemin` }),
		);
		child.on('close', (code) => {
			const chosen = out.trim();
			if (code === 0 && chosen) {
				// osascript ends folder paths with a slash; keep paths tidy.
				resolve({ ok: true, path: chosen.length > 1 ? chosen.replace(/[\\/]+$/, '') : chosen });
			} else if (code === 0 || /-128|cancel/i.test(err) || code === 1) {
				// -128 is osascript's "user cancelled"; zenity exits 1.
				resolve({ ok: true, cancelled: true });
			} else {
				resolve({ ok: false, error: err.trim() || `le sélecteur a échoué (code ${code})` });
			}
		});
	});
}
