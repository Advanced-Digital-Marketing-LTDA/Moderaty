// The repair rewrites recorded hashes only where the operator vouched for the
// old one, for all rows or for none.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { hashOf, migrationsArb, recordedHashes, recordHashes, writeMigrations } from './test-fixtures/migration-journal.mjs';
import { runScript, temporaryDatabases, temporaryFolders, withDatabase } from './test-fixtures/run-script.mjs';

const folder = temporaryFolders('reconcile');
const database = temporaryDatabases('reconcile-db');

/** A build, the rows whose migration file was edited after it ran, and the hashes the database holds. */
const driftArb = migrationsArb(1)
	.chain((migrations) => fc.record({ migrations: fc.constant(migrations), edited: fc.subarray(migrations, { minLength: 1 }) }))
	.map(({ migrations, edited }) => ({
		migrations, edited,
		wanted: migrations.map(({ sql }) => hashOf(sql)),
		held: migrations.map((migration) => hashOf(edited.includes(migration) ? `old ${migration.sql}` : migration.sql))
	}));

async function reconcile({ migrations, held, attested, url }) {
	const address = url ?? database();
	if (!url) await recordHashes(address, held);
	const expected = attested === undefined ? {} : { RECONCILE_EXPECTED_HASHES: typeof attested === 'string' ? attested : JSON.stringify(attested) };
	const run = await runScript('reconcile-migrations', { args: [writeMigrations(folder(), migrations)], env: { TURSO_DATABASE_URL: address, ...expected } });
	return { ...run, url: address, now: await recordedHashes(address) };
}

/** Fails unless the repair stopped, said why, and left every recorded hash as it was. */
async function expectRefused(input, reason) {
	const run = await reconcile(input);
	expect(run.code, run.output).toBe(1);
	expect(run.stderr).toMatch(reason);
	expect(run.now).toEqual(input.held);
}

test('vouched-for drift is repaired on every row, and a second run finds nothing to do', async () => {
	await fc.assert(
		fc.asyncProperty(driftArb, async ({ migrations, edited, held, wanted }) => {
			const run = await reconcile({ migrations, held, attested: held });
			expect(run, run.output).toMatchObject({ code: 0, now: wanted, stderr: '' });
			expect(run.stdout).toContain(run.url);
			expect(run.stdout).toContain(`${edited.length} hash(es) updated`);
			for (const migration of migrations) expect(run.stdout.includes(`${migration.tag}:`)).toBe(edited.includes(migration));
			const again = await reconcile({ migrations, held, url: run.url });
			expect(again).toMatchObject({ code: 0, now: wanted });
			expect(again.stdout).toContain('no drift');
		}),
		{ numRuns: 100 }
	);
}, 90_000);

test('a row nobody vouched for stops the whole repair, naming the row', async () => {
	await fc.assert(
		fc.asyncProperty(driftArb, fc.nat(), async ({ migrations, edited, held, wanted }, pick) => {
			const doubted = edited[pick % edited.length];
			const wrong = held.map((hash, i) => (migrations[i] === doubted ? wanted[i] : hash));
			await expectRefused({ migrations, held, attested: wrong }, new RegExp(`${doubted.tag}.*does not match the approved`));
			await expectRefused({ migrations, held }, new RegExp(`${edited[0].tag}.*RECONCILE_EXPECTED_HASHES`, 's'));
		}),
		{ numRuns: 100 }
	);
}, 80_000);

test('a database with more or fewer migrations than the build is never repaired', async () => {
	await fc.assert(
		fc.asyncProperty(driftArb, fc.boolean(), async ({ migrations, held }, more) => {
			const other = more ? [...held, hashOf('extra')] : held.slice(1);
			await expectRefused({ migrations, held: other, attested: other }, new RegExp(`${other.length} applied migrations but the journal has ${migrations.length}`));
			await expectRefused({ migrations, held, attested: other }, new RegExp(`has ${other.length} entries but the database has ${held.length}`));
		}),
		{ numRuns: 100 }
	);
}, 80_000);

test('a malformed list of vouched-for hashes is refused before the database is read', async () => {
	await fc.assert(
		fc.asyncProperty(driftArb, fc.constantFrom((held) => held[0], () => '{}', () => 'null', (held) => [...held.slice(1), held[0].slice(1)], (held) => [...held.slice(1), `${held[0]}0`], (held) => [...held.slice(1), held[0].toUpperCase().replace(/^./, 'G')], (held) => [...held.slice(1), 7]), async ({ migrations, held }, damage) => {
			await expectRefused({ migrations, held, attested: damage(held) }, /must be a JSON array of 64-char hex/);
		}),
		{ numRuns: 100 }
	);
}, 40_000);

test('a write that fails on any row takes the earlier rows back', async () => {
	await fc.assert(
		fc.asyncProperty(driftArb, fc.nat(), async ({ migrations, edited, held }, pick) => {
			const rowid = migrations.indexOf(edited[pick % edited.length]) + 1;
			const url = database();
			await recordHashes(url, held);
			await withDatabase(url, (client) => client.executeMultiple(`CREATE TRIGGER stop BEFORE UPDATE ON __drizzle_migrations WHEN OLD.rowid = ${rowid} BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`));
			await expectRefused({ migrations, held, attested: held, url }, /rolled back.*forced failure/);
		}),
		{ numRuns: 100 }
	);
}, 50_000);

test('a build whose migration file is gone cannot be used for a repair', async () => {
	await fc.assert(
		fc.asyncProperty(driftArb, fc.nat(), async ({ migrations, held }, pick) => {
			const url = database();
			await recordHashes(url, held);
			const metaDir = writeMigrations(folder(), migrations);
			const file = `${migrations[pick % migrations.length].tag}.sql`;
			rmSync(join(metaDir, '..', file));
			const run = await runScript('reconcile-migrations', { args: [metaDir], env: { TURSO_DATABASE_URL: url, RECONCILE_EXPECTED_HASHES: JSON.stringify(held) } });
			expect(run.code).toBe(1);
			expect(run.stderr).toContain(file);
			expect(await recordedHashes(url)).toEqual(held);
		}),
		{ numRuns: 100 }
	);
}, 40_000);
