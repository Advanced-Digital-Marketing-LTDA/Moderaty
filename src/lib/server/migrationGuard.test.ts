import fc from 'fast-check';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { expectInformativeLogs } from '$lib/server/testlogs';
import '$lib/server/testarbitraries';
import journal from '../../../drizzle/meta/_journal.json';

// Flippable so one test can run the guard as it behaves during `vite build`
// (prerender has no database) while every other test runs it as runtime code.
const environmentMock = vi.hoisted(() => ({ building: false }));
vi.mock('$app/env', () => ({
	get building() {
		return environmentMock.building;
	}
}));

const expected = (journal as { entries: unknown[] }).entries.length;
/** Asks the caller to come back, and names nothing internal. */
const PLAIN_ADVICE = new RegExp('^(?!.*(?:migrat|database|\\d)).*retry', 'i');
const comeBack = { status: 503, body: expect.objectContaining({ message: expect.stringMatching(PLAIN_ADVICE) }) };
const behindArb = fc.integer({ min: 0, max: expected - 1 });
const currentArb = fc.integer({ min: expected, max: expected + 3 });
const callsArb = fc.integer({ min: 1, max: 6 });

setupTestDb(['__drizzle_migrations']);

beforeAll(async () => {
	await testDb().client.execute('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)');
});

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	environmentMock.building = false;
	vi.restoreAllMocks();
});

/** A process that has just started, against a database with this many migrations applied. */
async function coldStart(applied: number) {
	await wipeTables(['__drizzle_migrations']);
	await migrateTo(applied);
	vi.mocked(console.error).mockClear();
	// The guard remembers a success for the life of the process.
	vi.resetModules();
	const { assertMigrationsCurrent } = await import('./migrationGuard');
	const queries = vi.spyOn(testDb().client, 'execute');
	queries.mockClear();
	/** Requests that arrive together, each passed or refused. */
	const requests = (count: number) => Promise.allSettled(Array.from({ length: count }, () => assertMigrationsCurrent()));
	return { requests, queries };
}

async function migrateTo(applied: number): Promise<void> {
	await testDb().client.execute({
		sql: `WITH RECURSIVE step(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM step WHERE n < ?1)
			INSERT OR IGNORE INTO __drizzle_migrations (id, hash, created_at) SELECT n, 'hash', n FROM step WHERE n <= ?1`,
		args: [applied]
	});
}

test('a database as new as the code, or newer, lets every request through and is asked once', async () => {
	await fc.assert(
		fc.asyncProperty(currentArb, callsArb, callsArb, async (applied, first, later) => {
			const { requests, queries } = await coldStart(applied);
			for (const count of [first, later]) expect(await requests(count)).toEqual(Array.from({ length: count }, () => ({ status: 'fulfilled', value: undefined })));
			expect(queries).toHaveBeenCalledTimes(1);
			expect(console.error).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

test('a database behind the code turns requests away with the numbers in the log only, until it is migrated', async () => {
	await fc.assert(
		fc.asyncProperty(behindArb, callsArb, currentArb, async (applied, count, upgraded) => {
			const { requests, queries } = await coldStart(applied);
			for (let round = 1; round <= 2; round++) {
				expect(await requests(count)).toEqual(Array.from({ length: count }, () => ({ status: 'rejected', reason: expect.objectContaining(comeBack) })));
				expect(queries).toHaveBeenCalledTimes(round);
			}
			expectInformativeLogs(vi.mocked(console.error));
			for (const [line] of vi.mocked(console.error).mock.calls) {
				expect(line).toContain(`${applied}/${expected}`);
				expect(line).toContain('db:migrate');
			}
			expect(console.error).toHaveBeenCalledTimes(2);

			await migrateTo(upgraded);
			expect(await requests(count)).toEqual(Array.from({ length: count }, () => ({ status: 'fulfilled', value: undefined })));
		}),
		{ numRuns: 100 }
	);
});

test('a database that cannot answer is an error, and the next request asks again; no answer counts as nothing applied', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string({ minLength: 1 }), callsArb, async (reason, count) => {
			const { requests } = await coldStart(expected);
			const ask = vi.spyOn(testDb().db, 'get').mockRejectedValueOnce(new Error(reason));
			expect(await requests(count)).toEqual(Array.from({ length: count }, () => ({ status: 'rejected', reason: new Error(reason) })));
			ask.mockResolvedValueOnce(undefined as never);
			expect(await requests(count)).toEqual(Array.from({ length: count }, () => ({ status: 'rejected', reason: expect.objectContaining(comeBack) })));
			expect(vi.mocked(console.error).mock.lastCall?.[0]).toContain(`0/${expected}`);
			ask.mockRestore();
			expect((await requests(count)).every(({ status }) => status === 'fulfilled')).toBe(true);
		}),
		{ numRuns: 100 }
	);
});

test('the build never asks for a database', async () => {
	await fc.assert(
		fc.asyncProperty(behindArb, callsArb, async (applied, count) => {
			const { requests, queries } = await coldStart(applied);
			environmentMock.building = true;
			expect((await requests(count)).every(({ status }) => status === 'fulfilled')).toBe(true);
			expect(queries).not.toHaveBeenCalled();
			environmentMock.building = false;
			expect((await requests(count)).every(({ status }) => status === 'rejected')).toBe(true);
		}),
		{ numRuns: 100 }
	);
});
