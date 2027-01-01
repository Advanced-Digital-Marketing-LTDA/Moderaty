import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DrizzleQueryError, eq } from 'drizzle-orm';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, send: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('./protonMail', async (original) => ({ ...(await original<typeof import('./protonMail')>()), sendProtonMailEmail: mocks.send }));

import { countDbStatements, setupTestDb, statementSql, testDb, wipeTables } from './testdb';
import './testarbitraries';
import { expectInformativeLogs } from './testlogs';
import { HOSTED, isOpen, iso, kindArb, paceCampaign, seedAccounts, SWITCHED_OFF, WELCOME_TABLES, welcomes } from './testwelcome';
import { memberships, organizations, welcomeEmails } from './db/schema';
import { ProtonMailSubmissionError, type ProtonMailMessage } from './protonMail';
import * as backfill from './welcomeBackfill';
import { enqueueWelcome, sweepWelcomeEmails } from './welcomeEmail';

setupTestDb(WELCOME_TABLES);

const START = Date.UTC(2030, 0, 1);
const MINUTE = 60_000;
const BUDGET = 10_000;
const NOTHING = { scanned: 0, queued: 0, enrollmentErrors: 0, accepted: 0, errors: 0, ambiguous: 0, suppressed: 0 };

const accept = async () => ({ messageId: '<accepted@moderaty.com>' });
beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START);
	Object.assign(mocks.env, HOSTED);
	mocks.send.mockReset().mockImplementation(accept);
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const change = (id: string, values: Partial<typeof welcomeEmails.$inferInsert>) => testDb().db.update(welcomeEmails).set(values).where(eq(welcomeEmails.userId, id));
const sentTo = () => mocks.send.mock.calls.map(([mail]) => (mail as ProtonMailMessage).toEmail.split('@')[0]);

/** A record a run may find: waiting to be sent, or left behind by a worker. Times are minutes before the run. */
const foundArb = fc.record({
	state: fc.constantFrom('queued', 'retryable_failure', 'claimed', 'in_flight', 'ambiguous', 'accepted', 'permanent_failure', 'no record'),
	minutes: fc.integer({ min: -2, max: 2 }),
	marked: fc.constantFrom({}, {}, {}, { suppressionReason: 'operator' }, { acceptedAt: iso(START - MINUTE) })
});
const resultArb = fc.constantFrom('accepted', 'failed', 'ambiguous', 'suppressed');

test('a run frees what dead workers left, sends the longest-waiting welcome, and reports it all', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(foundArb, { maxLength: 5 }), resultArb, fc.boolean(), async (found, drawn, paused) => {
			await wipeTables(WELCOME_TABLES);
			vi.mocked(console.error).mockClear();
			const accounts = found.map((record, index) => ({ ...record, id: `user-${index}`, kind: 'no record' }));
			await seedAccounts(accounts);
			if (paused) await paceCampaign(iso(START + 1)!);
			for (const { id, state, minutes, marked } of accounts) {
				if (state === 'no record') continue;
				await enqueueWelcome(testDb().db, id, 'signup');
				const at = iso(START - minutes * MINUTE);
				const held = state === 'claimed' || state === 'in_flight';
				const waits = state === 'queued' || state === 'retryable_failure';
				await change(id, { state, nextRetryAt: waits ? at : iso(START - 9 * MINUTE), claimToken: held ? 'worker' : null, leaseExpiresAt: held ? at : null, ...(waits ? marked : {}) });
			}
			const expired = accounts.filter(({ state, minutes }) => (state === 'claimed' || state === 'in_flight') && minutes >= 0);
			const free = expired.filter(({ state }) => state === 'claimed').map(({ id }) => ({ id, minutes: 0 }));
			const waiting = accounts.filter(({ state, minutes, marked }) => (state === 'queued' || state === 'retryable_failure') && minutes >= 0 && Object.keys(marked).length === 0);
			const next = [...waiting, ...free].sort((a, b) => b.minutes - a.minutes || a.id.localeCompare(b.id))[0];
			const fresh = accounts.filter(({ state }) => state === 'no record');
			// An empty queue leaves time to welcome someone this same run has just found.
			const target = paused ? undefined : (next ?? fresh[0]);
			// An account this run finds itself is checked as it is queued, not again when it is sent.
			const result = drawn === 'suppressed' && !next ? 'accepted' : drawn;
			if (target && result === 'suppressed') await testDb().client.execute({ sql: `UPDATE users SET email = 'nobody' WHERE id = ?`, args: [target.id] });
			mocks.send.mockReset().mockImplementation(async () => {
				if (result === 'accepted') return accept();
				throw result === 'failed' ? new ProtonMailSubmissionError('permanent', 'rejected', 'private') : new Error('private');
			});
			const before = await welcomes();

			const counts = await sweepWelcomeEmails(START + BUDGET);

			const abandoned = expired.filter(({ state }) => state === 'in_flight').length;
			const doubt = accounts.some(({ state }) => state === 'ambiguous') || abandoned > 0 || (target !== undefined && result === 'ambiguous');
			expect(counts).toEqual({
				scanned: accounts.length,
				queued: fresh.length,
				enrollmentErrors: 0,
				accepted: target && result === 'accepted' ? 1 : 0,
				errors: target && result === 'failed' ? 1 : 0,
				ambiguous: doubt ? 1 : 0,
				suppressed: target && result === 'suppressed' ? 1 : 0
			} satisfies typeof NOTHING);
			expect(sentTo()).toEqual(target && result !== 'suppressed' ? [target.id] : []);

			const now = await welcomes();
			for (const { id, state } of expired) {
				if (state === 'in_flight') expect(now.get(id)).toMatchObject({ state: 'ambiguous', lastError: 'abandoned_submission', nextRetryAt: null, claimToken: null, leaseExpiresAt: null });
				else if (id !== target?.id) expect(now.get(id)).toMatchObject({ state: 'queued', lastError: 'abandoned_claim', nextRetryAt: iso(START), claimToken: null, leaseExpiresAt: null });
			}
			const touched = new Set([...expired, ...fresh, ...(target ? [target] : [])].map(({ id }) => id));
			for (const { id } of accounts) if (!touched.has(id)) expect(now.get(id)).toEqual(before.get(id));
			expect(vi.mocked(console.error).mock.calls.filter(([line]) => String(line).includes('abandoned'))).toHaveLength(abandoned);
			expectInformativeLogs(console.error);
			expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private');
		}),
		{ numRuns: 250 }
	);
});

test('a run frees at most twenty-five dead claims, and the rest follow', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 40 }), async (count) => {
			await wipeTables(WELCOME_TABLES);
			await seedAccounts(Array.from({ length: count }, (_, index) => ({ id: `user-${index}`, kind: 'in_flight' })));
			await testDb().db.update(welcomeEmails).set({ claimToken: 'worker', leaseExpiresAt: iso(START) });
			const left = async () => [...(await welcomes()).values()].filter((row) => row.state === 'in_flight').length;
			for (let run = 1; run <= 2; run++) {
				await sweepWelcomeEmails(START + BUDGET);
				expect(await left()).toBe(Math.max(0, count - 25 * run));
			}
			expect(mocks.send).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

test('run after run, every account that may be welcomed gets one mail, and no other account gets any', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(kindArb, { maxLength: 6 }), fc.integer({ min: 1, max: 3 }), fc.constantFrom(undefined, '', 'true'), async (kinds, overlapping, enabled) => {
			await wipeTables(WELCOME_TABLES);
			mocks.env.WELCOME_EMAIL_ENABLED = enabled;
			mocks.send.mockClear();
			// These records are already due, so they are sent too.
			const accounts = kinds.map((kind, index) => ({ id: `user-${index}`, kind }));
			await seedAccounts(accounts);
			for (let run = 0; run <= accounts.length + 1; run++) {
				vi.setSystemTime(START + run * MINUTE);
				const results = await Promise.all(Array.from({ length: overlapping }, () => sweepWelcomeEmails(START + run * MINUTE + BUDGET)));
				expect(results.reduce((sum, counts) => sum + counts.accepted, 0)).toBeLessThanOrEqual(1);
				expect(mocks.send.mock.calls.length).toBeLessThanOrEqual(run + 1);
			}
			expect(sentTo().sort()).toEqual(accounts.filter(({ kind }) => isOpen(kind)).map(({ id }) => id));
		}),
		{ numRuns: 100 }
	);
});

test('with sending off, in a dry run, self-hosted, or out of time, a run does nothing at all', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(kindArb, { minLength: 1, maxLength: 4 }), fc.oneof(fc.constantFrom(...SWITCHED_OFF).map((settings) => ({ settings, budget: BUDGET })), fc.integer({ min: -5, max: 0 }).map((budget) => ({ settings: {}, budget }))), async (kinds, { settings, budget }) => {
			await wipeTables(WELCOME_TABLES);
			Object.assign(mocks.env, HOSTED, settings);
			await seedAccounts(kinds.map((kind, index) => ({ id: `user-${index}`, kind })));
			const before = await welcomes();
			const { value, count } = await countDbStatements(testDb().db, () => sweepWelcomeEmails(START + budget));
			expect([value, count]).toEqual([NOTHING, 0]);
			expect(await welcomes()).toEqual(before);
			expect(mocks.send).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

test('a send switch that is neither on nor off is an error that names it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string({ minLength: 1 }).filter((value) => value !== 'true' && value !== 'false'), async (value) => {
			mocks.env.WELCOME_EMAIL_ENABLED = value;
			await expect(backfill.enrollWelcomeCandidates(START + BUDGET)).rejects.toThrow(/^WELCOME_EMAIL_ENABLED /);
		}),
		{ numRuns: 100 }
	);
});

test('a run cut off at any point loses nobody and mails nobody twice', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 30 }), fc.array(fc.constantFrom('no record', 'queued', 'claimed', 'ambiguous'), { minLength: 1, maxLength: 3 }), async (survives, kinds) => {
			await wipeTables(WELCOME_TABLES);
			vi.setSystemTime(START);
			mocks.send.mockClear();
			const accounts = kinds.map((kind, index) => ({ id: `user-${index}`, kind: 'no record', state: kind }));
			await seedAccounts(accounts);
			for (const { id, state } of accounts) {
				if (state === 'no record') continue;
				await enqueueWelcome(testDb().db, id, 'signup');
				await change(id, { state, claimToken: state === 'claimed' ? 'worker' : null, leaseExpiresAt: state === 'claimed' ? iso(START) : null, nextRetryAt: state === 'queued' ? iso(START) : null });
			}
			// The time runs out after this many statements.
			let statements = 0;
			const late: string[] = [];
			const client = testDb().client;
			const execute = client.execute.bind(client);
			const transaction = client.transaction.bind(client);
			const spend = () => {
				if (++statements > survives) vi.setSystemTime(START + BUDGET);
			};
			const spies = [
				vi.spyOn(client, 'execute').mockImplementation(async (statement, args) => {
					if (Date.now() >= START + BUDGET) late.push(statementSql(statement));
					const result = await execute(statement, args);
					spend();
					return result;
				}),
				vi.spyOn(client, 'transaction').mockImplementation(async (...args) => {
					if (Date.now() >= START + BUDGET) late.push('transaction');
					const tx = await transaction(...args);
					spend();
					return tx;
				})
			];
			const counts = await sweepWelcomeEmails(START + BUDGET);
			for (const spy of spies) spy.mockRestore();
			// Past its time a run only finishes the step it was on: it puts back what it holds and starts nothing new.
			expect(late.length).toBeLessThanOrEqual(4);
			expect(mocks.send.mock.calls.length).toBe(counts.accepted);
			if (kinds.includes('ambiguous')) expect(counts.ambiguous).toBe(1);

			for (let run = 1; run <= 2 * kinds.length + 2; run++) {
				vi.setSystemTime(START + run * 2 * MINUTE);
				await sweepWelcomeEmails(Date.now() + BUDGET);
			}
			expect(sentTo().sort()).toEqual(accounts.filter(({ state }) => state !== 'ambiguous').map(({ id }) => id));
		}),
		{ numRuns: 150 }
	);
});

test('waiting welcomes still go out one a run, however long looking for new accounts takes', async () => {
	await fc.assert(
		// A walk may use up the run, or only outlast the pause between mails.
		fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.constantFrom(BUDGET, 5 * MINUTE), async (count, budget) => {
			await wipeTables(WELCOME_TABLES);
			vi.setSystemTime(START);
			mocks.send.mockClear();
			const ids = Array.from({ length: count }, (_, index) => `user-${index}`);
			await seedAccounts(ids.map((id) => ({ id, kind: 'no record' })));
			for (const id of ids) await enqueueWelcome(testDb().db, id, 'signup');
			const slow = vi.spyOn(backfill, 'enrollWelcomeCandidates').mockImplementation(async (deadline) => {
				vi.setSystemTime(Math.min(deadline, Date.now() + MINUTE));
				return { scanned: 0, queued: 0, enrollmentErrors: 0 };
			});
			for (let run = 0; run <= count; run++) {
				vi.setSystemTime(START + 2 * run * MINUTE);
				expect(await sweepWelcomeEmails(Date.now() + budget)).toEqual({ ...NOTHING, accepted: run < count ? 1 : 0 });
			}
			slow.mockRestore();
			expect(sentTo()).toEqual(ids);
		}),
		{ numRuns: 100 }
	);
});

test('a mail the provider took but the database could not record is never sent again', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (runs) => {
			await wipeTables(WELCOME_TABLES);
			vi.setSystemTime(START);
			mocks.send.mockClear();
			vi.mocked(console.error).mockClear();
			await seedAccounts([{ id: 'one', kind: 'no record' }]);
			await testDb().client.execute(`CREATE TRIGGER acceptance_fails BEFORE UPDATE ON welcome_emails
				WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'private trigger text'); END`);
			try {
				expect(await sweepWelcomeEmails(START + BUDGET)).toMatchObject({ accepted: 0, errors: 1 });
			} finally {
				await testDb().client.execute('DROP TRIGGER acceptance_fails');
			}
			expect((await welcomes()).get('one')).toMatchObject({ state: 'in_flight', acceptedAt: null });
			expectInformativeLogs(console.error);
			expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private');
			for (let run = 1; run <= runs; run++) {
				vi.setSystemTime(START + run * MINUTE);
				expect(await sweepWelcomeEmails(Date.now() + BUDGET)).toMatchObject({ accepted: 0, ambiguous: 1 });
			}
			expect((await welcomes()).get('one')).toMatchObject({ state: 'ambiguous' });
			expect(mocks.send).toHaveBeenCalledTimes(1);
		}),
		{ numRuns: 100 }
	);
});

test('an account whose team role makes no sense is set aside with its reason, and the next one is welcomed', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string().filter((role) => !['owner', 'admin', 'member'].includes(role)), async (role) => {
			await wipeTables(WELCOME_TABLES);
			vi.setSystemTime(START);
			mocks.send.mockClear();
			vi.mocked(console.error).mockClear();
			await seedAccounts([{ id: 'one', kind: 'no record' }, { id: 'two', kind: 'no record' }]);
			for (const id of ['one', 'two']) await enqueueWelcome(testDb().db, id, 'signup');
			await testDb().db.insert(organizations).values({ id: 'team', name: 'Team' });
			await testDb().db.insert(memberships).values({ userId: 'one', orgId: 'team', role });
			expect(await sweepWelcomeEmails(START + BUDGET)).toMatchObject({ errors: 1, accepted: 0 });
			expect((await welcomes()).get('one')).toMatchObject({ state: 'suppressed', suppressionReason: 'invalid_membership', lastError: 'invalid_membership', attempts: 0, nextRetryAt: null, claimToken: null, leaseExpiresAt: null });
			expect(vi.mocked(console.error).mock.calls).toEqual([[expect.stringMatching(/^\[welcome\] \S/), { category: 'invalid_membership' }]]);
			vi.setSystemTime(START + MINUTE);
			expect(await sweepWelcomeEmails(Date.now() + BUDGET)).toMatchObject({ errors: 0, accepted: 1 });
			expect(sentTo()).toEqual(['two']);
		}),
		{ numRuns: 100 }
	);
});

test('a database failure stops the run with an error that says nothing private, and claims stay as they were', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('select', 'update'), fc.constantFrom(['SQLITE_BUSY', 'database_busy'], ['SQLITE_ERROR', 'database_schema_or_query'], ['OTHER', 'unexpected_preparation_or_persistence']), fc.string({ minLength: 3 }), async (stage, [code, category], text) => {
			await wipeTables(WELCOME_TABLES);
			vi.mocked(console.error).mockClear();
			await seedAccounts([{ id: 'one', kind: 'in_flight' }]);
			await change('one', { claimToken: 'worker', leaseExpiresAt: iso(START) });
			const before = await welcomes();
			const secret = `private ${text}`;
			const operation = vi.spyOn(testDb().db, stage as 'select').mockImplementationOnce(() => {
				throw new DrizzleQueryError(`SELECT ${secret}`, [secret], Object.assign(new Error(secret), { code }));
			});
			const failure = (await sweepWelcomeEmails(START + BUDGET).catch((error: unknown) => error)) as Error;
			operation.mockRestore();
			expect(failure).toBeInstanceOf(Error);
			expect(failure.message).toMatch(/^Welcome .*failed/);
			expect(failure.cause).toBeUndefined();
			expect(vi.mocked(console.error).mock.calls).toEqual([[expect.stringMatching(/^\[welcome\] \S/), { category }]]);
			expect(`${failure.stack} ${JSON.stringify(vi.mocked(console.error).mock.calls)}`).not.toContain(secret);
			expect(await welcomes()).toEqual(before);
			expect(mocks.send).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});
