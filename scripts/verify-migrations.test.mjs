// The deploy is allowed only when the database records exactly the migrations
// of this build, each by the hash of its file.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { hashOf, migrationsArb, recordHashes, writeMigrations } from './test-fixtures/migration-journal.mjs';
import { runScript, temporaryDatabases, temporaryFolders } from './test-fixtures/run-script.mjs';

const folder = temporaryFolders('verify-migrations');
const database = temporaryDatabases('verify-migrations-db');
const sqlArb = fc.string({ minLength: 1, maxLength: 30 });
const build = (migrations) => writeMigrations(folder(), migrations);

/** Makes a database that records the given hashes; null leaves out the bookkeeping table. */
async function recorded(hashes) {
	const url = database();
	if (hashes !== null) await recordHashes(url, hashes);
	return url;
}

const verify = (metaDir, env) => runScript('verify-migrations', { args: [metaDir], env });
/** The tags reported as missing, in order. */
const missingIn = (run) => [...run.stderr.matchAll(/MISSING (\S+)/g)].map((match) => match[1]);

function expectStopped(run, reason) {
	expect(run.code).toBe(1);
	expect(run.stderr).toMatch(reason);
	expect(run.output).not.toContain('PASS');
}

test('a database that records every migration of the build passes, in any order', async () => {
	await fc.assert(
		fc.asyncProperty(migrationsArb(0), fc.boolean(), async (migrations, reverse) => {
			const hashes = migrations.map(({ sql }) => hashOf(sql));
			const run = await verify(build(migrations), { TURSO_DATABASE_URL: await recorded(reverse ? hashes.reverse() : hashes) });
			expect(run, run.output).toMatchObject({ code: 0, stderr: '' });
			expect(run.stdout).toContain('PASS');
			for (const { tag } of [...migrations.slice(0, 1), ...migrations.slice(-1)]) expect(run.stdout).toContain(tag);
			if (migrations.length > 0) expect(run.stdout).toContain(`all ${migrations.length} migrations`);
		}),
		{ numRuns: 100 }
	);
}, 50_000);

test('every migration that is missing, or was edited after it ran, is named, and nothing else is', async () => {
	await fc.assert(
		fc.asyncProperty(migrationsArb(1).chain((all) => fc.tuple(fc.constant(all), fc.subarray(all, { minLength: 1 }))), fc.constantFrom('missing', 'edited', 'fresh'), async ([migrations, affected], how) => {
			const hashes = migrations.flatMap((migration) => (!affected.includes(migration) ? [hashOf(migration.sql)] : how === 'edited' ? [hashOf(`${migration.sql}-- old`)] : []));
			const run = await verify(build(migrations), { TURSO_DATABASE_URL: await recorded(how === 'fresh' ? null : hashes) });
			const missing = how === 'fresh' ? migrations : affected;
			expectStopped(run, new RegExp(`${missing.length} missing, ${how === 'edited' ? affected.length : 0} extra`));
			expect(missingIn(run)).toEqual(missing.map(({ tag }) => tag));
			expect(/does not exist/.test(run.stderr)).toBe(how === 'fresh');
		}),
		{ numRuns: 100 }
	);
}, 40_000);

test('a recorded migration that the build does not have stops the deploy', async () => {
	await fc.assert(
		fc.asyncProperty(migrationsArb(0), fc.uniqueArray(sqlArb.map((sql) => hashOf(`unknown ${sql}`)), { minLength: 1, maxLength: 3 }), async (migrations, unknown) => {
			const run = await verify(build(migrations), { TURSO_DATABASE_URL: await recorded([...migrations.map(({ sql }) => hashOf(sql)), ...unknown]) });
			expectStopped(run, new RegExp(`0 missing, ${unknown.length} extra`));
			expect([...run.stderr.matchAll(/EXTRA applied hash ([0-9a-f]+)/g)].map((match) => match[1])).toEqual(unknown.map((hash) => hash.slice(0, 12)));
		}),
		{ numRuns: 100 }
	);
}, 40_000);

test('a check that cannot read its inputs never passes', async () => {
	await fc.assert(
		fc.asyncProperty(migrationsArb(1), fc.nat(), async (migrations, pick) => {
			const url = await recorded(migrations.map(({ sql }) => hashOf(sql)));
			const metaDir = build(migrations);
			const { tag } = migrations[pick % migrations.length];
			expectStopped(await verify(metaDir, {}), /TURSO_DATABASE_URL is not set/);
			expectStopped(await verify(folder(), { TURSO_DATABASE_URL: url }), /no journal at/);
			expectStopped(await verify(metaDir, { TURSO_DATABASE_URL: 'http://127.0.0.1:1', TURSO_AUTH_TOKEN: 'test-token' }), /cannot read __drizzle_migrations/);
			expectStopped(await runScript('verify-migrations', { args: [metaDir, metaDir], env: { TURSO_DATABASE_URL: url } }), /Usage.*verify-migrations/);
			rmSync(join(metaDir, '..', `${tag}.sql`));
			expectStopped(await verify(metaDir, { TURSO_DATABASE_URL: url }), new RegExp(`${tag}.*broken journal`));
		}),
		{ numRuns: 100 }
	);
}, 190_000);
