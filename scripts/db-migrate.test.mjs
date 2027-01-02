// The real command on a copy of the repository's database scripts: all
// pending migrations or none, and every failure with its cause.
import { copyFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { hashOf, named, recordedHashes, writeMigrations } from './test-fixtures/migration-journal.mjs';
import { everyRow } from './test-fixtures/migrated-database.mjs';
import { runNode, temporaryFolders, withDatabase } from './test-fixtures/run-script.mjs';

const folder = temporaryFolders('db-migrate');
const repository = fileURLToPath(new URL('..', import.meta.url));
const wordArb = fc.stringMatching(/^[a-z]{3,8}$/);
/** Tables of their own, each with a column added in a second step. */
const filesArb = fc.uniqueArray(wordArb, { minLength: 1, maxLength: 3 }).map((names) => names.flatMap((name) => [`CREATE TABLE "t_${name}" (id INTEGER);`, `ALTER TABLE "t_${name}" ADD "c_${name}" TEXT;`]));

/** Copies the database scripts to a new folder, whose name has a space, with these migrations. */
function project(files) {
	const root = join(folder(), 'a project');
	mkdirSync(join(root, 'scripts'), { recursive: true });
	symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir');
	copyFileSync(join(repository, 'package.json'), join(root, 'package.json'));
	for (const name of ['netlify-migrate', 'db-preflight', 'db-migrate', 'migration-config', 'verify-migrations']) copyFileSync(join(repository, 'scripts', `${name}.mjs`), join(root, 'scripts', `${name}.mjs`));
	writeMigrations(join(root, 'drizzle'), named(files));
	return { root, url: `file:${join(root, 'test.db')}` };
}

const environment = (url, token = '') => ({ TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: token });
const script = ({ root, url }, name, { args = [], env = {} } = {}) => runNode([join(root, 'scripts', `${name}.mjs`), ...args], { cwd: root, env: { ...environment(url), ...env } });
const columns = (url) => withDatabase(url, async (client) => (await client.execute("SELECT m.name AS owner, c.name FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.name LIKE 't\\_%' ESCAPE '\\' ORDER BY 1, 2")).rows.map((row) => `${row.owner}.${row.name}`));

function expectStopped(run, ...reasons) {
	expect(run.code).toBe(1);
	expect(run.stderr).toContain('blocking the deploy');
	for (const reason of reasons) expect(run.stderr).toContain(reason);
	expect(run.stdout).not.toMatch(/migrations applied|proceeding/);
}

test('npm run db:migrate applies every pending migration once, and the check after it agrees', async () => {
	await fc.assert(
		fc.asyncProperty(filesArb, fc.nat(), async (files, pick) => {
			const db = project(files.slice(0, pick % files.length));
			for (const applied of [files.slice(0, pick % files.length), files, files]) {
				writeMigrations(join(db.root, 'drizzle'), named(applied));
				const code = await new Promise((resolve) => { execFile('npm', ['run', 'db:migrate'], { cwd: db.root, env: { ...process.env, ...environment(db.url) } }, (error) => resolve(error?.code ?? 0)); });
				expect(code).toBe(0);
				expect(await recordedHashes(db.url)).toEqual(applied.map(hashOf));
				const expected = applied.flatMap((sql) => (sql.startsWith('CREATE') ? [`${sql.split('"')[1]}.id`] : [`${sql.split('"')[1]}.${sql.split('"')[3]}`]));
				expect(await columns(db.url)).toEqual(expected.sort());
			}
			expect(await script(db, 'verify-migrations')).toMatchObject({ code: 0 });
		}),
		{ numRuns: 100 }
	);
}, 730_000);

test('a migration that fails takes the earlier ones of the run back, and the deploy stops with the cause', async () => {
	await fc.assert(
		fc.asyncProperty(filesArb, fc.nat(), fc.boolean(), async (files, pick, throughGate) => {
			const at = pick % (files.length + 1);
			const db = project([...files.slice(0, at), 'INSERT INTO missing_table VALUES (1);', ...files.slice(at)]);
			const run = throughGate
				? await script(db, 'netlify-migrate', { env: { CONTEXT: 'production', MODERATY_MIGRATE_TEST_HOOKS: '' } })
				: await script(db, 'db-migrate');
			expectStopped(run, 'no such table: missing_table', ...(throughGate ? ['db:migrate failed'] : []));
			expect(run.output).not.toContain('verify-migrations:');
			expect(await columns(db.url)).toEqual([]);
			expect(await everyRow(db.url)).toEqual({ __drizzle_migrations: [] });
		}),
		{ numRuns: 100 }
	);
}, 200_000);

test('a failure never shows the credentials, wherever they were configured', async () => {
	await fc.assert(
		fc.asyncProperty(wordArb.map((word) => `key_${word}`), wordArb.map((word) => `name-${word}`), wordArb.map((word) => `pass/${word}`), async (secret, username, password) => {
			const leaking = project([`INSERT INTO missing_${secret} VALUES (1);`]);
			const inToken = await script(leaking, 'db-migrate', { env: environment(leaking.url, secret) });
			const inQuery = await script(leaking, 'db-migrate', { env: environment(`${leaking.url}?authToken=${secret}`, 'another-token') });
			const address = `libsql://${username}:${encodeURIComponent(password)}@127.0.0.1`;
			const inAddress = await script(leaking, 'db-migrate', { env: environment(address, 'another-token') });
			expectStopped(inToken, 'no such table: missing_[REDACTED]');
			expectStopped(inQuery, 'no such table: missing_[REDACTED]');
			expectStopped(inAddress, 'URL that includes credentials', '[REDACTED]');
			for (const run of [inToken, inQuery, inAddress]) {
				for (const hidden of [secret, username, password, encodeURIComponent(password)]) expect(run.output).not.toContain(hidden);
			}
		}),
		{ numRuns: 100 }
	);
}, 550_000);

test('a folder that is not a migration folder is refused before the database is touched', async () => {
	await fc.assert(
		fc.asyncProperty(filesArb, wordArb, async (files, name) => {
			const db = project(files);
			expectStopped(await script(db, 'db-migrate', { args: [join(db.root, 'drizzle', `not-${name}`)] }), 'must be named meta');
			expect(await everyRow(db.url)).toEqual({});
		}),
		{ numRuns: 100 }
	);
}, 200_000);
