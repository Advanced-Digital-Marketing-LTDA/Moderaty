// drizzle-kit exits 1 with no output when it cannot connect, so this script
// runs first: a usable database passes, and every other one stops the deploy
// with the driver's own error.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { runScript, temporaryDatabases, temporaryFolders, withDatabase } from './test-fixtures/run-script.mjs';

const database = temporaryDatabases('db-preflight');
const folder = temporaryFolders('db-preflight-files');
const wordArb = fc.stringMatching(/^[a-z]{1,8}$/);
const preflight = (url, token = '') => runScript('db-preflight', { env: { TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: token } });
const contents = (url) => withDatabase(url, async (client) => {
	const tables = (await client.execute('SELECT name, sql FROM sqlite_master ORDER BY name')).rows;
	return Promise.all(tables.map(async ({ name, sql }) => [name, sql, (await client.execute(`SELECT * FROM "${name}"`)).rows]));
});

/** Fails unless the deploy stops and the reason is on stderr, where the deploy log shows it. */
function expectBlocked(run, reason) {
	expect(run.code).toBe(1);
	expect(run.stderr).toMatch(reason);
	expect(run.stderr).toContain('blocking the deploy');
	expect(run.stdout).toBe('');
}

test('a writable database passes and keeps exactly what it held', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(wordArb, { maxLength: 3 }), fc.array(fc.string(), { maxLength: 3 }), async (tables, values) => {
			const url = database();
			await withDatabase(url, async (client) => {
				for (const table of tables) {
					await client.execute(`CREATE TABLE "t_${table}" (value TEXT)`);
					for (const value of values) await client.execute({ sql: `INSERT INTO "t_${table}" VALUES (?)`, args: [value] });
				}
			});
			const before = await contents(url);
			const run = await preflight(url);
			expect(run, run.output).toMatchObject({ code: 0, stderr: '' });
			expect(run.stdout).not.toBe('');
			expect(await contents(url)).toEqual(before);
		}),
		{ numRuns: 100 }
	);
}, 50_000);

test('an address that is no database, or that nobody answers, stops the deploy with the real error', async () => {
	await fc.assert(
		fc.asyncProperty(wordArb, fc.integer({ min: 1, max: 9 }), async (word, port) => {
			expectBlocked(await preflight(word), /URL_INVALID/);
			expectBlocked(await preflight(`http://127.0.0.1:${port}`, word), /fetch failed|ECONNREFUSED|bad port/i);
		}),
		{ numRuns: 100 }
	);
}, 90_000);

test('a database that can be read but not written stops the deploy', async () => {
	await fc.assert(
		fc.asyncProperty(wordArb, async (name) => {
			const path = join(folder(), `${name}.db`);
			writeFileSync(path, '');
			expect((await preflight(`file:${path}`)).code).toBe(0);
			chmodSync(path, 0o444);
			expectBlocked(await preflight(`file:${path}`), /read.?only/i);
		}),
		{ numRuns: 100 }
	);
}, 90_000);
