import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { createClient } from '@libsql/client';

import * as schema from '$lib/server/db/schema';

// $env/dynamic/private merges values from .env files under vitest, so
// vi.stubEnv cannot unset them; mock the module instead.
const fakeEnv = vi.hoisted(() => ({ values: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: fakeEnv.values }));
vi.mock('@libsql/client', async (importOriginal) => ({ ...(await importOriginal<typeof import('@libsql/client')>()), createClient: vi.fn() }));
const openClient = vi.mocked(createClient);
/** Stands in for a connection; these tests only build queries. */
class Connection {}

const nameArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
const localUrlArb = fc.oneof(fc.constant(':memory:'), nameArb.map((name) => `file:/tmp/${name}.db?mode=memory`));
const remoteUrlArb = fc.tuple(fc.constantFrom('libsql', 'https'), nameArb, fc.constantFrom('', '/file:', '/:memory:')).map(([scheme, host, path]) => `${scheme}://${host}.example${path}`);
const noneArb = fc.constantFrom(undefined, '');

async function freshDb(url: string | undefined, token: string | undefined) {
	fakeEnv.values.TURSO_DATABASE_URL = url;
	fakeEnv.values.TURSO_AUTH_TOKEN = token;
	vi.resetModules();
	openClient.mockReset().mockImplementation(() => new Connection() as ReturnType<typeof createClient>);
	return await import('./index');
}

const DONE = 'done';

test('a missing setting stops the first query, never the build, and is named', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.oneof(
				fc.record({ url: noneArb, token: fc.option(nameArb, { nil: undefined }), missing: fc.constant('TURSO_DATABASE_URL') }),
				fc.record({ url: remoteUrlArb, token: noneArb, missing: fc.constant('TURSO_AUTH_TOKEN') })
			),
			async ({ url, token, missing }) => {
				const { db } = await freshDb(url, token);
				expect(() => db.select()).toThrow(`${missing} is required`);
				expect(openClient).not.toHaveBeenCalled();
			}
		),
		{ numRuns: 100 }
	);
});

test('the database named in the settings is opened once, on first use, with its token if it has one', async () => {
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.tuple(localUrlArb, fc.oneof(noneArb, nameArb)), fc.tuple(remoteUrlArb, nameArb)), fc.constantFrom('users' as const, 'channels' as const), async ([url, token], table) => {
			const { db } = await freshDb(url, token);
			expect(openClient).not.toHaveBeenCalled();
			// Taken out of the object, a method still works on the same database.
			const { select } = db;
			expect(select().from(schema[table]).toSQL().sql).toContain(`from "${table}"`);
			const all = { users: () => db.query.users.findMany().toSQL().sql, channels: () => db.query.channels.findMany().toSQL().sql };
			expect(all[table]()).toContain(`"${table}"`);
			expect(openClient.mock.calls).toEqual([[{ url, authToken: token || undefined }]]);
		}),
		{ numRuns: 100 }
	);
});

test('only a locked database is tried again, up to the limit, a little later each time', async () => {
	const { withBusyRetry } = await freshDb(':memory:', undefined);
	const lockArb = fc.constantFrom('SQLITE_LOCKED', 'SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT');
	const otherArb = fc.constantFrom('SQLITE_CONSTRAINT', 'NOT_SQLITE_BUSY', undefined);
	const wrapped = (code: string | undefined, deep: boolean) => Object.assign(new Error('failed'), deep ? { cause: { code } } : { code });
	vi.useFakeTimers();
	try {
		await fc.assert(
			fc.asyncProperty(fc.array(lockArb, { maxLength: 5 }), fc.option(otherArb, { nil: null }), fc.boolean(), fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }), async (locks, other, deep, limit) => {
				const failures = [...locks, ...(other === null ? [] : [other])].map((code) => wrapped(code, deep));
				const times: number[] = [];
				const work = vi.fn(async () => {
					times.push(Date.now());
					const failure = failures[times.length - 1];
					if (failure) throw failure;
					return DONE;
				});
				const running = withBusyRetry(work, limit).catch((error: unknown) => error);
				await vi.runAllTimersAsync();
				const allowed = limit ?? 3;
				const tries = Math.min(allowed, locks.length + 1);
				expect(await running).toBe(failures[tries - 1] ?? DONE);
				expect(times).toHaveLength(tries);
				const waits = times.slice(1).map((time, i) => time - times[i]);
				for (const [i, wait] of waits.entries()) expect(wait).toBeGreaterThan(waits[i - 1] ?? 0);
				expect(waits.every((wait) => wait < 1000)).toBe(true);
			})
		);
	} finally {
		vi.useRealTimers();
	}
});
