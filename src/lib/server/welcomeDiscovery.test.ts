import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Client } from '@libsql/client';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { setupTestDb, statementSql, testDb, wipeTables } from './testdb';
import './testarbitraries';
import { expectInformativeLogs } from './testlogs';
import { closedKindArb, HOSTED, isOpen, iso, kindArb, openKindArb, seedAccounts, SWITCHED_OFF, WELCOME_TABLES, welcomes } from './testwelcome';
import { deleteUserRecords } from './deletion';
import { welcomeDiscovery, welcomeEmails } from './db/schema';
import { backfillWelcomeBatch, enrollWelcomeCandidates, previewWelcomeBackfill, welcomeQueueStatus } from './welcomeBackfill';
import * as enrollment from './welcomeEnrollment';

setupTestDb(WELCOME_TABLES);

const PAGE = 25;
const START = Date.UTC(2030, 0, 1);
const BUDGET = 10_000;
const LEASE = 60_000;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START);
	Object.assign(mocks.env, HOSTED);
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const checkpoint = () => testDb().db.select().from(welcomeDiscovery).get();
const discover = () => enrollWelcomeCandidates(Date.now() + BUDGET);
/** Accounts with ids in a random order of creation; `gap` leaves room between ids for later sign-ups. */
const named = (kinds: string[], gap = 1) => kinds.map((kind, index) => ({ id: `user-${String(index * gap).padStart(4, '0')}`, kind }));
const populationArb = fc.array(kindArb, { maxLength: 60, size: 'max' });

/** What discovery leaves behind for an account it has looked at. */
function expectInspected(kind: string, id: string, now: Awaited<ReturnType<typeof welcomes>>, before: Awaited<ReturnType<typeof welcomes>>) {
	const was = before.get(id);
	if (isOpen(kind)) {
		expect(now.get(id)).toMatchObject({
			state: 'queued', cohort: 'official-hosted', attempts: 0, acceptedAt: null, suppressionReason: null,
			source: was?.source ?? 'historical_unknown', messageId: was?.messageId ?? expect.stringMatching(/^<moderaty-welcome-[a-f0-9]{48}@moderaty\.com>$/),
			queuedAt: expect.any(String), nextRetryAt: expect.any(String)
		});
	} else if (kind === 'unreachable') expect(now.get(id)).toMatchObject({ state: 'suppressed', suppressionReason: 'invalid_recipient', queuedAt: null, nextRetryAt: null });
	else expect(now.get(id)).toEqual(was);
}

test('discovery walks every account in order, a page at a time, queues each one not yet welcomed once, and starts over', async () => {
	await fc.assert(
		fc.asyncProperty(populationArb, async (kinds) => {
			await wipeTables(WELCOME_TABLES);
			const accounts = named(kinds);
			await seedAccounts(accounts);
			const before = await welcomes();
			const pages = Math.max(1, Math.ceil(accounts.length / PAGE));
			for (let page = 1; page <= pages; page++) {
				const seen = accounts.slice((page - 1) * PAGE, page * PAGE);
				expect(await discover()).toEqual({ scanned: seen.length, queued: seen.filter(({ kind }) => isOpen(kind)).length, enrollmentErrors: 0 });
				const now = await welcomes();
				for (const { id, kind } of accounts.slice(0, page * PAGE)) expectInspected(kind, id, now, before);
				for (const { id } of accounts.slice(page * PAGE)) expect(now.get(id)).toEqual(before.get(id));
				expect(await checkpoint()).toMatchObject({ claimToken: null, leaseExpiresAt: null, afterUserId: page === pages ? null : seen.at(-1)!.id });
			}
			const done = await welcomes();
			expect(await discover()).toEqual({ scanned: Math.min(PAGE, accounts.length), queued: 0, enrollmentErrors: 0 });
			expect(await welcomes()).toEqual(done);
		}),
		{ numRuns: 100 }
	);
});

test('accounts that appear during a walk are reached by the end of the next one, however many keep arriving', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(closedKindArb, { minLength: 1, maxLength: 60, size: 'max' }), fc.nat(), async (kinds, where) => {
			await wipeTables(WELCOME_TABLES);
			await seedAccounts(named(kinds, 2));
			await discover();
			const late = `user-${String((where % kinds.length) * 2 + 1).padStart(4, '0')}`;
			await seedAccounts([{ id: late, kind: 'no record' }]);
			// Sign-ups with ever higher ids must not keep the walk from coming back around.
			for (let tick = 0; tick < 2 * Math.ceil((kinds.length + 2) / PAGE) + 1; tick++) {
				await seedAccounts([{ id: `z-${tick}`, kind: 'no record' }]);
				await discover();
			}
			expect((await welcomes()).get(late)).toMatchObject({ state: 'queued' });
		}),
		{ numRuns: 100 }
	);
});

test('nothing is looked at while sending is off or the time is spent', async () => {
	await fc.assert(
		fc.asyncProperty(openKindArb, fc.oneof(fc.constantFrom(...SWITCHED_OFF).map((settings) => ({ settings, budget: BUDGET })), fc.integer({ min: -5, max: 0 }).map((budget) => ({ settings: {}, budget }))), async (kind, { settings, budget }) => {
			await wipeTables(WELCOME_TABLES);
			Object.assign(mocks.env, HOSTED, settings);
			await seedAccounts([{ id: 'user', kind }]);
			const before = await welcomes();
			expect(await enrollWelcomeCandidates(START + budget)).toEqual({ scanned: 0, queued: 0, enrollmentErrors: 0 });
			expect(await welcomes()).toEqual(before);
			expect(await checkpoint()).toBeUndefined();
		}),
		{ numRuns: 100 }
	);
});

test('accounts that cannot be enrolled never hold up the others, and are tried again on the next walk', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 40, size: 'max' }), async (fails) => {
			await wipeTables(WELCOME_TABLES);
			const accounts = named(fails.map(() => 'no record'));
			const failing = new Set(accounts.filter((_, index) => fails[index]).map(({ id }) => id));
			await seedAccounts(accounts);
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			log.mockClear();
			await testDb().client.execute(`CREATE TRIGGER enrollment_fails BEFORE INSERT ON welcome_emails
				WHEN NEW.user_id IN (${[...failing, ''].map((id) => `'${id}'`).join()}) BEGIN SELECT RAISE(ABORT, 'private trigger text'); END`);
			try {
				let errors = 0;
				for (let seen = 0; seen < accounts.length; seen += PAGE) {
					const page = accounts.slice(seen, seen + PAGE);
					const bad = page.filter(({ id }) => failing.has(id)).length;
					expect(await discover()).toEqual({ scanned: page.length, queued: page.length - bad, enrollmentErrors: bad });
					errors += bad;
				}
				expect([...(await welcomes()).keys()]).toEqual(accounts.map(({ id }) => id).filter((id) => !failing.has(id)));
				expect(log).toHaveBeenCalledTimes(errors);
				for (const [, detail] of log.mock.calls) expect(detail).toEqual({ category: 'unexpected_preparation_or_persistence' });
				expectInformativeLogs(log);
			} finally {
				await testDb().client.execute('DROP TRIGGER enrollment_fails');
			}
			for (let seen = 0; seen < accounts.length; seen += PAGE) await discover();
			expect((await welcomes()).size).toBe(accounts.length);
		}),
		{ numRuns: 100 }
	);
});

test('a walk that runs out of time stops after the account it was on, even a failed one, and the next goes on from there', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.nat(), fc.boolean(), fc.constantFrom(BUDGET, LEASE + 1), async (count, at, fails, slow) => {
			await wipeTables(WELCOME_TABLES);
			vi.setSystemTime(START);
			const accounts = named(Array<string>(count).fill('no record'));
			await seedAccounts(accounts);
			const stop = at % count;
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const enqueue = enrollment.enqueueWelcome;
			const spy = vi.spyOn(enrollment, 'enqueueWelcome').mockImplementation(async (handle, userId, source) => {
				const late = userId === accounts[stop].id;
				if (late) vi.setSystemTime(START + slow);
				if (late && fails) throw new Error('private');
				return enqueue(handle, userId, source);
			});
			expect(await discover()).toEqual({ scanned: stop + 1, queued: stop + (fails ? 0 : 1), enrollmentErrors: fails ? 1 : 0 });
			spy.mockRestore();
			const last = stop === count - 1;
			expect(await checkpoint()).toMatchObject({ afterUserId: last ? null : accounts[stop].id, cycleEndUserId: last ? null : accounts.at(-1)!.id, claimToken: null, leaseExpiresAt: null });
			if (!last) expect(await discover()).toEqual({ scanned: count - stop - 1, queued: count - stop - 1, enrollmentErrors: 0 });
			expect([...(await welcomes()).keys()]).toEqual(accounts.map(({ id }) => id).filter((id) => !fails || id !== accounts[stop].id));
		}),
		{ numRuns: 100 }
	);
});

/** Holds the first read of a page of accounts until released. */
async function holdFirstPage() {
	let started = () => {};
	let release = () => {};
	const ready = new Promise<void>((resolve) => (started = resolve));
	const pending = new Promise<void>((resolve) => (release = resolve));
	const client = testDb().client;
	const execute = client.execute.bind(client);
	let held = false;
	const spy = vi.spyOn(client, 'execute').mockImplementation(async (statement, args) => {
		const result = await execute(statement, args);
		if (!held && /^select .* from "users"/i.test(statementSql(statement))) {
			held = true;
			started();
			await pending;
		}
		return result;
	});
	return { ready, release, restore: () => spy.mockRestore() };
}

test('two walks never share a page: a second one waits out the first one\'s minute, then takes over for good', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 50 }), fc.integer({ min: 0, max: 2 * LEASE }), async (count, later) => {
			await wipeTables(WELCOME_TABLES);
			vi.setSystemTime(START);
			await seedAccounts(named(Array<string>(count).fill('no record')));
			const page = Math.min(count, PAGE);
			const gate = await holdFirstPage();
			const first = enrollWelcomeCandidates(START + 3 * LEASE);
			await gate.ready;
			vi.setSystemTime(START + later);
			const expired = later >= LEASE;
			const second = await enrollWelcomeCandidates(START + 3 * LEASE);
			expect(second).toEqual({ scanned: expired ? page : 0, queued: expired ? page : 0, enrollmentErrors: 0 });
			const taken = await checkpoint();
			gate.release();
			expect(await first).toEqual({ scanned: expired ? 0 : page, queued: expired ? 0 : page, enrollmentErrors: 0 });
			if (expired) expect(await checkpoint()).toEqual(taken);
			gate.restore();
			expect((await welcomes()).size).toBe(page);
		}),
		{ numRuns: 100 }
	);
});

test('a worker that lost its turn while an enrollment failed leaves its successor\'s place alone', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.integer({ min: 0, max: 2 * LEASE }), async (count, later) => {
			await wipeTables(WELCOME_TABLES);
			vi.setSystemTime(START);
			await seedAccounts(named(Array<string>(count).fill('no record')));
			const successor = { claimToken: 'successor', afterUserId: 'z-after', cycleEndUserId: 'z-end', leaseExpiresAt: iso(START + later + LEASE) };
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const failing = vi.spyOn(enrollment, 'enqueueWelcome').mockImplementation(async () => {
				vi.setSystemTime(START + later);
				throw new Error('private');
			});
			// The successor takes over after the failed enrollment is rolled back, before its place is noted.
			const client = testDb().client;
			const execute = client.execute.bind(client);
			let taken = false;
			const spy = vi.spyOn(client, 'execute').mockImplementation(async (statement, args) => {
				if (!taken && statementSql(statement).startsWith('update "welcome_discovery" set "after_user_id"')) {
					taken = true;
					await testDb().db.update(welcomeDiscovery).set(successor);
				}
				return execute(statement, args);
			});
			expect(await enrollWelcomeCandidates(START + 3 * LEASE)).toEqual({ scanned: 0, queued: 0, enrollmentErrors: 1 });
			spy.mockRestore();
			failing.mockRestore();
			expect(await checkpoint()).toMatchObject(successor);
		}),
		{ numRuns: 100 }
	);
});

test('an account that is deleted, welcomed or suppressed just before its turn is not queued', async () => {
	await fc.assert(
		fc.asyncProperty(
			// Only an account with a welcome record can be welcomed or suppressed.
			fc.constantFrom('delete', 'accept', 'suppress').chain((change) => fc.tuple(change === 'delete' ? openKindArb : openKindArb.filter((kind) => kind !== 'no record'), fc.constant(change))),
			fc.boolean(),
			async ([kind, change], byOperator) => {
			await wipeTables(WELCOME_TABLES);
			await seedAccounts([{ id: 'user', kind }]);
			const transaction = testDb().db.transaction.bind(testDb().db);
			// Discovery claims its turn in a transaction of its own before the account's.
			let left = byOperator ? 1 : 2;
			const spy = vi.spyOn(testDb().db, 'transaction').mockImplementation((async (callback, ...rest) => {
				if (--left === 0) {
					if (change === 'delete') await deleteUserRecords('user');
					else await testDb().db.update(welcomeEmails).set(change === 'accept' ? { acceptedAt: iso(START) } : { suppressionReason: 'operator' }).where(eq(welcomeEmails.userId, 'user'));
				}
				return transaction(callback, ...rest);
			}) as typeof transaction);
			const result = byOperator ? await backfillWelcomeBatch({ limit: 1 }) : await discover();
			spy.mockRestore();
			expect(result).toMatchObject({ scanned: 1, queued: 0 });
			const now = (await welcomes()).get('user');
			if (change === 'delete') expect(now).toBeUndefined();
			else expect(now).toMatchObject({ state: expect.stringMatching(/^(historical_unknown|never_sent)$/), attempts: 0 });
		}),
		{ numRuns: 100 }
	);
});

/** How much work SQLite does on account reads during `run`. */
async function accountReadSteps(run: () => Promise<unknown>) {
	let scans = 0;
	let steps = 0;
	const spies: { mockRestore(): void }[] = [];
	const observe = (handle: Pick<Client, 'execute'>) => {
		const execute = handle.execute.bind(handle);
		spies.push(vi.spyOn(handle, 'execute').mockImplementation(async (statement, args) => {
			const result = await execute(statement, args);
			const sql = statementSql(statement);
			if (/^select .* from "users"/i.test(sql)) {
				const stats = await execute({ sql: 'SELECT nscan, nstep FROM sqlite_stmt WHERE sql = ?', args: [sql] });
				expect(stats.rows.length).toBeGreaterThan(0);
				for (const row of stats.rows) {
					scans += Number(row.nscan);
					steps += Number(row.nstep);
				}
			}
			return result;
		}));
	};
	const client = testDb().client;
	observe(client);
	const transaction = client.transaction.bind(client);
	spies.push(vi.spyOn(client, 'transaction').mockImplementation(async (...args) => {
		const tx = await transaction(...args);
		observe(tx);
		return tx;
	}));
	await run();
	for (const spy of spies) spy.mockRestore();
	return { scans, steps };
}

test('one page costs the same however many accounts were already welcomed', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 4 * PAGE, max: 1_500 }), async (count) => {
			await wipeTables(WELCOME_TABLES);
			const accounts = named(Array<string>(count).fill('accepted'));
			for (let at = 0; at < count; at += 500) await seedAccounts(accounts.slice(at, at + 500));
			const { scans, steps } = await accountReadSteps(discover);
			expect(scans).toBeLessThan(PAGE);
			expect(steps).toBeLessThan(2_500);
		}),
		{ numRuns: 100 }
	);
});

test('the operator preview counts exactly what batches of any size then queue, and neither touches another account', async () => {
	await fc.assert(
		fc.asyncProperty(populationArb, fc.integer({ min: 1, max: PAGE }), async (kinds, limit) => {
			await wipeTables(WELCOME_TABLES);
			const accounts = named(kinds);
			await seedAccounts(accounts);
			const before = await welcomes();
			const eligible = accounts.filter(({ kind }) => isOpen(kind));
			expect(await previewWelcomeBackfill()).toEqual({
				total: accounts.length,
				eligible: eligible.length,
				excluded: accounts.length - eligible.length,
				historicalUnknown: eligible.filter(({ id }) => before.get(id)?.state !== 'never_sent').length
			});
			expect(await welcomes()).toEqual(before);

			let cursor: string | null = null;
			for (let seen = 0; seen === 0 || cursor; seen += limit) {
				const page = accounts.slice(seen, seen + limit);
				const batch = await backfillWelcomeBatch({ afterUserId: cursor, limit });
				expect(batch).toEqual({ scanned: page.length, queued: page.filter(({ kind }) => isOpen(kind)).length, nextCursor: page.length === limit ? page.at(-1)!.id : null });
				cursor = batch.nextCursor;
			}
			const now = await welcomes();
			for (const { id, kind } of accounts) {
				if (isOpen(kind)) expectInspected(kind, id, now, before);
				else expect(now.get(id)).toEqual(before.get(id));
			}
			const counts: Record<string, number> = {};
			for (const { state } of now.values()) counts[state] = (counts[state] ?? 0) + 1;
			expect(await welcomeQueueStatus()).toEqual(counts);
			expect(await previewWelcomeBackfill()).toMatchObject({ eligible: 0 });
		}),
		{ numRuns: 100 }
	);
});

test('the preview counts past its own page size', async () => {
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.integer({ min: 249, max: 520 }), fc.constantFrom(250, 500)), async (count) => {
			await wipeTables(WELCOME_TABLES);
			await seedAccounts(named(Array<string>(count).fill('no record')));
			expect(await previewWelcomeBackfill()).toEqual({ total: count, eligible: count, excluded: 0, historicalUnknown: count });
		}),
		{ numRuns: 100 }
	);
});

test('the operator commands refuse a batch that is not one to twenty-five accounts, and any deployment but the hosted one', async () => {
	const limitArb = fc.oneof(fc.integer({ max: 0 }), fc.integer({ min: PAGE + 1 }), fc.double({ min: 1, max: PAGE }).filter((limit) => !Number.isInteger(limit)));
	await fc.assert(
		fc.asyncProperty(limitArb, fc.constantFrom('self-hosted', undefined), async (limit, deployment) => {
			Object.assign(mocks.env, HOSTED);
			await expect(backfillWelcomeBatch({ limit })).rejects.toThrow(/limit/);
			mocks.env.MODERATY_DEPLOYMENT = deployment;
			for (const command of [() => backfillWelcomeBatch({ limit: 1 }), previewWelcomeBackfill, welcomeQueueStatus]) await expect(command()).rejects.toThrow(/official-hosted/);
		}),
		{ numRuns: 100 }
	);
});
