// Test-only: runs a script of this folder as the operator does, and gives
// each test file a folder that is gone when its tests end.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { afterAll } from 'vitest';

/** Returns a function that makes a new empty folder on each call. */
export function temporaryFolders(name) {
	const root = mkdtempSync(join(tmpdir(), `${name}-`));
	let made = 0;
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	return () => {
		const folder = join(root, String(++made));
		mkdirSync(folder);
		return folder;
	};
}

/** Returns a function that makes the address of a new database file on each call. */
export function temporaryDatabases(name) {
	const folder = temporaryFolders(name);
	return () => `file:${join(folder(), 'test.db')}`;
}

/** Opens a database, hands it over and closes it again. */
export async function withDatabase(url, use) {
	const client = createClient({ url });
	try {
		return await use(client);
	} finally {
		client.close();
	}
}

/** The result of a child process, whether it passed or failed. */
export function runNode(args, { env = {}, cwd, timeout } = {}) {
	const { TURSO_DATABASE_URL: _url, TURSO_AUTH_TOKEN: _token, ...inherited } = process.env;
	return new Promise((resolve) => {
		execFile(process.execPath, args, { cwd, timeout, env: { ...inherited, ...env }, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
			resolve({ code: error ? (error.code ?? error.signal) : 0, stdout, stderr, output: stdout + stderr });
		});
	});
}

/** Runs scripts/<name>.mjs without any inherited database credentials. */
export const runScript = (name, { args = [], ...options } = {}) =>
	runNode([fileURLToPath(new URL(`../${name}.mjs`, import.meta.url)), ...args], options);
