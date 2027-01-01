import { asc, eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { UNLIMITED_ACCESS_EMAILS: '', MODERATY_DEPLOYMENT: 'official-hosted' } as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { countDbStatements, DAY_MS, setupTestDb, statementSql, testDb, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
import { db } from '$lib/server/db';
import { creditTransactions, memberships, organizations, stripePendingReversals, stripeSubscriptionPeriods, stripeAutoTopupRecoveries, stripeRefundObservations, stripeDisputeReversals, users } from '$lib/server/db/schema';
import {
	applyLedgerDelta, assertCreditsPurchasable, commentChargeRef, consumeCredit, consumeCreditsBulk, drainPendingReversals, findGrantForStripe, getCredits, hasChargeAnchor,
	listCreditTransactions, monthStartIso, orgIsMetered, pauseForObservedStripeRefund, queuePendingReversal, sweepStalePendingReversals, usageSummary,
	UNMETERED_CREDIT_GRANT_ERROR, UNMETERED_CREDIT_PURCHASE_ERROR
} from './ledger';

const TABLES = ['organizations', 'credit_transactions', 'stripe_pending_reversals', 'stripe_subscription_periods', 'stripe_auto_topup_recoveries', 'stripe_refund_observations', 'memberships', 'users'];
setupTestDb(TABLES);

const NOW = Date.parse('2026-11-15T12:00:00.000Z');
const at = (offset: number) => new Date(NOW + offset).toISOString();

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'], now: NOW });
	vi.spyOn(console, 'error').mockImplementation(() => {});
	mocks.env.MODERATY_DEPLOYMENT = 'official-hosted';
	mocks.env.UNLIMITED_ACCESS_EMAILS = '';
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const orgRow = async (id = 'org-1') => (await db.select().from(organizations).where(eq(organizations.id, id)).get())!;
const rows = () => db.select().from(creditTransactions).orderBy(asc(creditTransactions.id)).all();
const periodRows = () => db.select().from(stripeSubscriptionPeriods).orderBy(asc(stripeSubscriptionPeriods.id)).all();
const recoveries = () => db.select().from(stripeAutoTopupRecoveries).all();

async function seedOrg(values: Partial<typeof organizations.$inferInsert> = {}): Promise<void> {
	await wipeTables(TABLES);
	await db.insert(organizations).values({ id: 'org-1', name: 'Org', ...values });
}

// ---------------------------------------------------------------------------
// Balances and charges
// ---------------------------------------------------------------------------

const allowanceArb = { included: fc.nat(6), spent: fc.nat(6) };
const anyPeriodArb = fc.record({
	status: fc.constantFrom('paid', 'paid', 'paid', 'refunded', 'disputed', 'void'),
	start: fc.constantFrom(-2 * DAY_MS, -DAY_MS, 0, 1),
	end: fc.constantFrom(-1, 0, 1, DAY_MS, 2 * DAY_MS),
	...allowanceArb
});
// Often enough live, so a batch regularly runs from one period into the next.
const livePeriodArb = fc.record({ status: fc.constant('paid'), start: fc.constant(-DAY_MS), end: fc.constantFrom(DAY_MS, 2 * DAY_MS), included: fc.nat(6), spent: fc.oneof(fc.constant(0), fc.nat(6)) });
const withConsumed = <T extends { included: number; spent: number }>(period: T) => ({ ...period, consumed: Math.min(period.spent, period.included) });
type Period = (typeof anyPeriodArb extends fc.Arbitrary<infer T> ? T : never) & { consumed: number };
const periodsArb: fc.Arbitrary<Period[]> = fc.oneof(
	fc.array(fc.oneof(anyPeriodArb, livePeriodArb).map(withConsumed), { maxLength: 3 }),
	fc.array(livePeriodArb.map(withConsumed), { minLength: 2, maxLength: 3 })
);
const accountArb = fc
	.record({
		plan: fc.constantFrom('free', 'hosted', 'lifetime'),
		subscribed: fc.boolean(),
		credits: fc.oneof(fc.constant(null), fc.nat(8)),
		periods: periodsArb,
		listed: fc.boolean()
	})
	// A paid period always comes with its subscription.
	.map((account) => ({ ...account, subscribed: account.subscribed || account.periods.length > 0 }));
type Account = typeof accountArb extends fc.Arbitrary<infer T> ? T : never;

async function seedAccount(account: Account): Promise<void> {
	await seedOrg({ plan: account.plan, creditsRemaining: account.credits, stripeSubscriptionId: account.subscribed ? 'sub-1' : null });
	for (const [n, period] of account.periods.entries()) {
		await db.insert(stripeSubscriptionPeriods).values({
			orgId: 'org-1', subscriptionId: 'sub-1', invoiceId: `in-${n}`, periodKey: `p-${n}`, periodStart: at(period.start), periodEnd: at(period.end),
			includedCredits: period.included, consumedCredits: period.consumed, status: period.status
		});
	}
	await db.insert(users).values({ id: 'user-1', googleSub: 'sub-1', email: 'owner@example.test', displayName: 'Owner' });
	await db.insert(memberships).values({ userId: 'user-1', orgId: 'org-1', role: 'owner' });
	mocks.env.UNLIMITED_ACCESS_EMAILS = account.listed ? 'owner@example.test' : '';
}

const spendable = (period: Account['periods'][number]) => period.status === 'paid' && period.start <= 0 && period.end > 0;
/** Lifetime, complimentary, and accounts that never bought anything are never counted. */
const isMetered = (account: Account) => account.plan !== 'lifetime' && !account.listed && (account.plan === 'hosted' || account.subscribed || account.credits !== null);
const balanceOf = (account: Account) => (account.credits ?? 0) + account.periods.filter(spendable).reduce((sum, period) => sum + period.included - period.consumed, 0);

test('the balance is the purchased credits plus what is left of every live paid period', async () => {
	await fc.assert(
		fc.asyncProperty(accountArb, async (account) => {
			await seedAccount(account);
			expect(await getCredits('org-1')).toBe(balanceOf(account));
			expect(await orgIsMetered('org-1')).toBe(isMetered(account));
		})
	);
});

const refArb = fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j');

test('each ref is charged at most once, from the period that expires first and then from purchased credits', async () => {
	await fc.assert(
		fc.asyncProperty(accountArb, fc.array(fc.array(refArb, { maxLength: 8 }), { minLength: 1, maxLength: 3 }), fc.constantFrom('comment' as const, 'feedback' as const), async (account, batches, refType) => {
			await seedAccount(account);
			const anchored = new Set<string>();
			const consumed = account.periods.map((period) => period.consumed);
			let credits = account.credits;
			let written = 0;
			// Periods in the order they must be spent: earliest end first.
			const order = account.periods.map((_, n) => n).filter((n) => spendable(account.periods[n])).sort((a, b) => account.periods[a].end - account.periods[b].end || a - b);
			for (const batch of batches) {
				const unique = [...new Set(batch)];
				const result = await consumeCreditsBulk(db, 'org-1', refType, batch);
				if (unique.length === 0) {
					expect(result).toEqual({ charged: [], covered: [], uncharged: [] });
				} else if (!isMetered(account)) {
					expect(result).toEqual({ charged: [], covered: [], uncharged: unique, metered: false });
				} else {
					const covered = unique.filter((ref) => anchored.has(ref));
					const wanted = unique.filter((ref) => !anchored.has(ref));
					const fromPeriods = account.plan === 'hosted' || account.subscribed ? order.reduce((sum, n) => sum + account.periods[n].included - consumed[n], 0) : 0;
					const periodFunded = Math.min(wanted.length, fromPeriods);
					const charged = wanted.slice(0, periodFunded + Math.min(wanted.length - periodFunded, Math.max(0, credits ?? 0)));
					expect(result).toEqual({ charged, covered, uncharged: wanted.slice(charged.length), metered: true });
					let owed = periodFunded;
					for (const n of order) {
						const take = Math.min(owed, account.periods[n].included - consumed[n]);
						consumed[n] += take;
						owed -= take;
					}
					const added = (await rows()).slice(written);
					expect(added.map((row) => [row.refId, row.refType, row.delta, row.reason, row.balanceAfter])).toEqual(
						charged.map((ref, i) => [ref, refType, -1, 'consume', i < periodFunded ? credits : (credits ?? 0) - (i - periodFunded + 1)])
					);
					if (charged.length > periodFunded) credits = (credits ?? 0) - (charged.length - periodFunded);
					written += added.length;
					for (const ref of charged) anchored.add(ref);
				}
				expect((await orgRow()).creditsRemaining).toBe(credits);
				expect((await periodRows()).map((row) => row.consumedCredits)).toEqual(consumed);
				expect(await rows()).toHaveLength(written);
				for (const ref of unique) expect(await hasChargeAnchor(db, 'org-1', refType, ref)).toBe(anchored.has(ref));
			}
		}),
		{ numRuns: 150 }
	);
});

test('a single comment charge says whether this call took the credit', async () => {
	await fc.assert(
		fc.asyncProperty(accountArb, refArb, fc.option(fc.uuid()), async (account, comment, scan) => {
			await seedAccount(account);
			const ref = commentChargeRef(comment, scan);
			expect(ref === comment).toBe(scan === null);
			expect(ref.startsWith(comment)).toBe(true);
			const affordable = isMetered(account) && (account.plan === 'hosted' || account.subscribed ? balanceOf(account) : (account.credits ?? 0)) > 0;
			expect(await consumeCredit(db, 'org-1', ref)).toBe(affordable);
			expect(await hasChargeAnchor(db, 'org-1', 'comment', ref)).toBe(affordable);
			expect(await consumeCredit(db, 'org-1', ref)).toBe(false);
		})
	);
});

test('an allowance that cannot be taken as it was read aborts the whole charge', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 5 }), fc.nat(5), async (size, included, credits) => {
			await seedOrg({ plan: 'hosted', creditsRemaining: credits, stripeSubscriptionId: 'sub-1' });
			await db.insert(stripeSubscriptionPeriods).values({ orgId: 'org-1', subscriptionId: 'sub-1', invoiceId: 'in-1', periodKey: 'p', periodStart: at(-1), periodEnd: at(1), includedCredits: included });
			await testDb().client.execute('CREATE TRIGGER taken BEFORE UPDATE ON stripe_subscription_periods BEGIN SELECT RAISE(IGNORE); END');
			try {
				await expect(consumeCreditsBulk(db, 'org-1', 'comment', Array.from({ length: size }, (_, i) => `ref-${i}`))).rejects.toThrow();
			} finally {
				await testDb().client.execute('DROP TRIGGER taken');
			}
			expect(await rows()).toEqual([]);
			expect((await orgRow()).creditsRemaining).toBe(credits);
		}),
		{ numRuns: 100 }
	);
});

test('the number of statements does not grow with the batch', async () => {
	const statements = async (size: number) => {
		await seedOrg({ plan: 'hosted', creditsRemaining: 1000, stripeSubscriptionId: 'sub-1' });
		await db.insert(stripeSubscriptionPeriods).values({ orgId: 'org-1', subscriptionId: 'sub-1', invoiceId: 'in-1', periodKey: 'p', periodStart: at(-1), periodEnd: at(1), includedCredits: 1000 });
		const run = await countDbStatements(testDb().db, () => consumeCreditsBulk(db, 'org-1', 'comment', Array.from({ length: size }, (_, i) => `ref-${i}`)));
		expect(run.value.charged).toHaveLength(size);
		return run.count;
	};
	const one = await statements(1);
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 300 }), async (size) => {
			expect(await statements(size)).toBe(one);
		}),
		{ numRuns: 100 }
	);
	await expect(countDbStatements(testDb().db, () => consumeCreditsBulk(db, 'no-org', 'comment', []))).resolves.toMatchObject({ count: 0 });
});

test('every ledger operation on a missing org is an error', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uuid(), async (orgId) => {
			const missing = `org not found: ${orgId}`;
			await expect(getCredits(orgId)).rejects.toThrow(missing);
			await expect(orgIsMetered(orgId)).rejects.toThrow(missing);
			await expect(assertCreditsPurchasable(orgId)).rejects.toThrow(missing);
			await expect(consumeCredit(db, orgId, 'c')).rejects.toThrow(missing);
			await expect(applyLedgerDelta(db, { orgId, delta: 1, reason: 'purchase', refType: 'charge', refId: 'ch' })).rejects.toThrow(missing);
		}),
		{ numRuns: 100 }
	);
});

test('only an unlimited plan is refused a credit purchase', async () => {
	await fc.assert(
		fc.asyncProperty(accountArb, async (account) => {
			await seedAccount(account);
			const purchase = assertCreditsPurchasable('org-1');
			if (account.plan === 'lifetime') await expect(purchase).rejects.toThrow(UNMETERED_CREDIT_PURCHASE_ERROR);
			else await expect(purchase).resolves.toBeUndefined();
		}),
		{ numRuns: 100 }
	);
});

// ---------------------------------------------------------------------------
// Grants and reversals
// ---------------------------------------------------------------------------

const deltaArb = fc.record({
	delta: fc.integer({ min: -50, max: 50 }).filter((value) => value !== 0),
	reason: fc.constantFrom('purchase' as const, 'auto_topup' as const, 'refund' as const, 'dispute' as const, 'adjust' as const),
	refType: fc.constantFrom('charge' as const, 'checkout_session' as const, 'refund' as const),
	refId: fc.constantFrom('r1', 'r2', 'r3', 'r4'),
	floorAtZero: fc.boolean(),
	upgrade: fc.boolean()
});

test('each anchor is applied exactly once; refunds floor at zero and an unlimited plan takes no grant', async () => {
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.constant(null), fc.nat(30)), fc.array(deltaArb, { minLength: 1, maxLength: 8 }), async (start, deltas) => {
			await seedOrg({ creditsRemaining: start });
			let balance = start;
			let lifetime = false;
			const seen = new Set<string>();
			const applied: [number, number][] = [];
			for (const { upgrade, ...input } of deltas) {
				if (upgrade) {
					lifetime = true;
					await db.update(organizations).set({ plan: 'lifetime' });
				}
				const anchor = `${input.refType} ${input.refId}`;
				const call = applyLedgerDelta(db, { orgId: 'org-1', ...input });
				if (seen.has(anchor)) {
					expect(await call).toBe(false);
				} else if (input.delta > 0 && lifetime) {
					await expect(call).rejects.toThrow(UNMETERED_CREDIT_GRANT_ERROR);
				} else {
					expect(await call).toBe(true);
					seen.add(anchor);
					// A refund never leaves debt behind, whatever it takes.
					const floored = input.reason === 'refund' || (input.delta < 0 && input.floorAtZero);
					balance = floored ? Math.max(0, (balance ?? 0) + input.delta) : (balance ?? 0) + input.delta;
					applied.push([input.delta, balance]);
				}
				expect((await orgRow()).creditsRemaining).toBe(balance);
				expect((await rows()).map((row) => [row.delta, row.balanceAfter])).toEqual(applied);
			}
		})
	);
});

test('a refund that fails half way changes neither the ledger, the balance nor automatic top-up', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 500 }), async (credits) => {
			await seedOrg({ creditsRemaining: credits, autoTopupEnabled: 1, autoTopupState: 'idle' });
			await testDb().client.execute("CREATE TRIGGER fail_refund_balance BEFORE UPDATE OF credits_remaining ON organizations BEGIN SELECT RAISE(ABORT, 'refund write failed'); END");
			try {
				await expect(applyLedgerDelta(db, { orgId: 'org-1', delta: -credits, reason: 'refund', refType: 'refund', refId: 'ch' })).rejects.toThrow('Failed query');
			} finally {
				await testDb().client.execute('DROP TRIGGER fail_refund_balance');
			}
			expect(await rows()).toEqual([]);
			expect(await orgRow()).toMatchObject({ creditsRemaining: credits, autoTopupEnabled: 1 });
		}),
		{ numRuns: 100 }
	);
});

const grantRow = fc.record({
	reason: fc.constantFrom('purchase' as const, 'auto_topup' as const, 'adjust' as const, 'consume' as const),
	delta: fc.integer({ min: -20, max: 20 }),
	paymentIntentId: fc.constantFrom(null, 'pi-1', 'pi-2'),
	chargeId: fc.constantFrom(null, 'ch-1', 'ch-2')
});

test('what a payment granted is the sum of its positive rows, never a restore', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(grantRow, { maxLength: 6 }), fc.constantFrom(undefined, 'pi-1', 'pi-2'), fc.constantFrom(undefined, 'ch-1', 'ch-2'), async (ledger, paymentIntentId, chargeId) => {
			await seedOrg();
			for (const [n, row] of ledger.entries()) await db.insert(creditTransactions).values({ orgId: 'org-1', refType: 'admin', refId: `r-${n}`, ...row });
			const granted = ledger.filter((row) => row.delta > 0 && row.reason !== 'adjust' && ((paymentIntentId && row.paymentIntentId === paymentIntentId) || (chargeId && row.chargeId === chargeId)));
			expect(await findGrantForStripe(db, { paymentIntentId, chargeId })).toEqual(
				granted.length ? { orgId: 'org-1', credits: granted.reduce((sum, row) => sum + row.delta, 0) } : null
			);
		})
	);
});

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

const usageRow = fc.record({
	reason: fc.constantFrom('consume' as const, 'consume' as const, 'refund' as const, 'dispute' as const, 'purchase' as const),
	delta: fc.integer({ min: -9, max: 9 }),
	// The month starts 14.5 days before NOW.
	age: fc.constantFrom(0, DAY_MS, 14 * DAY_MS, 15 * DAY_MS, 400 * DAY_MS)
});

test('usage counts only consumption, this month and ever, without fetching the rows', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(usageRow, { maxLength: 10 }), fc.nat(50), async (ledger, credits) => {
			await seedOrg({ creditsRemaining: credits });
			await db.insert(organizations).values({ id: 'org-2', name: 'Other' });
			for (const [n, { age, ...row }] of ledger.entries()) await db.insert(creditTransactions).values({ orgId: 'org-1', refType: 'comment', refId: `r-${n}`, createdAt: at(-age), ...row });
			await db.insert(creditTransactions).values({ orgId: 'org-2', refType: 'comment', refId: 'other', delta: -3, reason: 'consume' });
			const spent = ledger.filter((row) => row.reason === 'consume' && row.delta < 0);
			const client = testDb().client;
			const execute = client.execute.bind(client);
			const executed: string[] = [];
			const spy = vi.spyOn(client, 'execute').mockImplementation((statement) => {
				executed.push(statementSql(statement));
				return execute(statement);
			});
			try {
				expect(await usageSummary('org-1')).toEqual({
					remaining: credits,
					usedLifetime: spent.reduce((sum, row) => sum - row.delta, 0),
					usedThisMonth: spent.filter((row) => row.age <= 14 * DAY_MS).reduce((sum, row) => sum - row.delta, 0)
				});
			} finally {
				spy.mockRestore();
			}
			for (const statement of executed.filter((text) => /from [`"]credit_transactions[`"]/.test(text))) expect(statement).toContain('SUM(');
		}),
		{ numRuns: 100 }
	);
});

test('a month starts at midnight UTC on its first day', () => {
	fc.assert(
		fc.property(fc.date({ min: new Date('2000-01-01'), max: new Date('2099-12-31'), noInvalidDate: true }), (date) => {
			vi.setSystemTime(date);
			const start = new Date(monthStartIso());
			expect(monthStartIso().slice(0, 7)).toBe(date.toISOString().slice(0, 7));
			expect([start.getUTCDate(), start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds(), start.getUTCMilliseconds()]).toEqual([1, 0, 0, 0, 0]);
		})
	);
});

test('history is the newest rows first, capped at the limit', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.nat(3), { maxLength: 8 }), fc.integer({ min: 1, max: 6 }), async (ages, limit) => {
			await seedOrg();
			for (const [n, age] of ages.entries()) await db.insert(creditTransactions).values({ orgId: 'org-1', refType: 'comment', refId: `r-${n}`, delta: -1, reason: 'consume', createdAt: at(-age * DAY_MS) });
			const newest = ages.map((age, n) => ({ age, n })).sort((a, b) => a.age - b.age || b.n - a.n).map(({ n }) => `r-${n}`);
			expect((await listCreditTransactions('org-1', limit)).map((row) => row.refId)).toEqual(newest.slice(0, limit));
		}),
		{ numRuns: 100 }
	);
});

// ---------------------------------------------------------------------------
// Reversals that arrived before their grant
// ---------------------------------------------------------------------------

test('a queued reversal is one per charge and reason, and keeps the first facts it learned', async () => {
	const facts = fc.record({ reason: fc.constantFrom('refund' as const, 'dispute' as const), disputeId: fc.option(fc.constantFrom('d1', 'd2'), { nil: undefined }), occurredAt: fc.option(fc.constantFrom(at(-1), at(-2)), { nil: undefined }) });
	await fc.assert(
		fc.asyncProperty(fc.array(facts, { minLength: 1, maxLength: 6 }), async (calls) => {
			await wipeTables(TABLES);
			for (const call of calls) await queuePendingReversal('ch', call.reason, call.disputeId, call.occurredAt);
			const queued = await db.select().from(stripePendingReversals).all();
			expect(queued.map((row) => row.reason).sort()).toEqual([...new Set(calls.map((call) => call.reason))].sort());
			for (const row of queued) {
				const same = calls.filter((call) => call.reason === row.reason);
				expect(row.disputeId).toBe(same.find((call) => call.disputeId)?.disputeId ?? null);
				expect(row.occurredAt).toBe(same.find((call) => call.occurredAt)?.occurredAt ?? null);
			}
		}),
		{ numRuns: 100 }
	);
});

const REFUNDED_AT = -DAY_MS;
const owedArb = fc.record({
	refund: fc.boolean(),
	dispute: fc.constantFrom('none' as const, 'open' as const, 'won' as const),
	granted: fc.integer({ min: 1, max: 100 }),
	spent: fc.nat(100),
	consent: fc.constantFrom(null, -60_000, 60_000),
	dated: fc.boolean()
});
type Owed = typeof owedArb extends fc.Arbitrary<infer T> ? T : never;

async function seedOwed(owed: Owed, grantLanded = true): Promise<void> {
	await seedOrg({ creditsRemaining: owed.granted - Math.min(owed.spent, owed.granted), autoTopupEnabled: 1, autoTopupState: 'idle', autoTopupConsentedAt: owed.consent === null ? null : at(REFUNDED_AT + owed.consent) });
	if (grantLanded) await db.insert(creditTransactions).values({ orgId: 'org-1', delta: owed.granted, reason: 'purchase', refType: 'charge', refId: 'ch', chargeId: 'ch' });
	await wipeTables(['stripe_dispute_reversals']);
	if (owed.refund) {
		await queuePendingReversal('ch', 'refund', undefined, owed.dated ? at(REFUNDED_AT) : undefined);
		// An undated reversal is dated by when it was first queued.
		await db.update(stripePendingReversals).set({ createdAt: at(REFUNDED_AT) });
	}
	if (owed.dispute !== 'none') {
		await queuePendingReversal('ch', 'dispute', 'dp');
		await db.insert(stripeDisputeReversals).values({ disputeId: 'dp', chargeId: 'ch', status: owed.dispute === 'won' ? 'won' : 'pending', source: 'unknown' });
	}
}

/** A lost dispute takes the whole grant, even into debt; a refund then floors at zero. */
function settled(owed: Owed) {
	let balance = owed.granted - Math.min(owed.spent, owed.granted);
	if (owed.dispute === 'open') balance -= owed.granted;
	if (owed.refund) balance = Math.max(0, balance - owed.granted);
	const paused = owed.refund && (owed.consent === null || owed.consent < 0);
	return { creditsRemaining: balance, autoTopupEnabled: owed.dispute === 'open' || paused ? 0 : 1 };
}

test('once the grant lands, every queued reversal applies exactly once', async () => {
	await fc.assert(
		fc.asyncProperty(owedArb, async (owed) => {
			const queued = Number(owed.refund) + Number(owed.dispute !== 'none');
			await seedOwed(owed, false);
			expect(await drainPendingReversals('ch')).toBe(0);
			expect(await db.select().from(stripePendingReversals)).toHaveLength(queued);

			await seedOwed(owed);
			expect(await drainPendingReversals('ch')).toBe(queued);
			expect(await orgRow()).toMatchObject(settled(owed));
			expect(await db.select().from(stripePendingReversals)).toEqual([]);
			// Each reversal is anchored under its own kind, and a dispute stops charging.
			for (const row of await rows()) if (row.reason === 'refund' || row.reason === 'dispute') expect(row.refType).toBe(row.reason);
			if (owed.dispute === 'open') expect((await orgRow()).autoTopupState).toBe('disabled');
			expect(await drainPendingReversals('ch')).toBe(0);
			expect(await orgRow()).toMatchObject(settled(owed));
			if (owed.dispute !== 'none') {
				expect(await db.select().from(stripeDisputeReversals).get()).toMatchObject({ source: 'credits', status: owed.dispute === 'won' ? 'restored' : 'reversed' });
			}
		}),
		{ numRuns: 100 }
	);
});

test('a stop part way through keeps what is still owed, and a retry ends in the same state', async () => {
	await fc.assert(
		fc.asyncProperty(owedArb.filter((owed) => owed.refund && owed.dispute !== 'none'), fc.constantFrom(1, 2), async (owed, stopAt) => {
			await seedOwed(owed);
			const transaction = testDb().db.transaction.bind(testDb().db);
			let calls = 0;
			const spy = vi.spyOn(testDb().db, 'transaction').mockImplementation(async (callback) => {
				calls += 1;
				if (calls === stopAt) throw new Error('process stopped');
				return transaction(callback);
			});
			try {
				await expect(drainPendingReversals('ch')).rejects.toThrow('process stopped');
			} finally {
				spy.mockRestore();
			}
			expect(await db.select().from(stripePendingReversals)).toHaveLength(3 - stopAt);
			await drainPendingReversals('ch');
			expect(await db.select().from(stripePendingReversals)).toEqual([]);
			expect(await orgRow()).toMatchObject(settled(owed));
		}),
		{ numRuns: 100 }
	);
});

test('the sweep drops only reversals older than two weeks, at most one batch at a time', async () => {
	const TWO_WEEKS = 14 * DAY_MS;
	await fc.assert(
		fc.asyncProperty(fc.array(fc.constantFrom(0, TWO_WEEKS - 1, TWO_WEEKS + 1, 3 * TWO_WEEKS), { maxLength: 8 }), fc.integer({ min: 1, max: 5 }), async (ages, limit) => {
			await wipeTables(TABLES);
			for (const [n, age] of ages.entries()) await db.insert(stripePendingReversals).values({ chargeId: `ch-${n}`, reason: 'refund', createdAt: at(-age) });
			vi.mocked(console.error).mockClear();
			const stale = ages.filter((age) => age > TWO_WEEKS).length;
			const dropped = await sweepStalePendingReversals(limit);
			expect(dropped).toBe(Math.min(stale, limit));
			const left = await db.select().from(stripePendingReversals).all();
			expect(left).toHaveLength(ages.length - dropped);
			expect(left.filter((row) => row.createdAt <= at(-TWO_WEEKS - 1))).toHaveLength(stale - dropped);
			expect(vi.mocked(console.error).mock.calls.length > 0).toBe(dropped > 0);
		}),
		{ numRuns: 100 }
	);
});

// ---------------------------------------------------------------------------
// Refunds seen on Stripe pause automatic top-up
// ---------------------------------------------------------------------------

const minutes = (n: number) => at(-DAY_MS + n * 60_000);
const enabledOrg = (consentMinute: number | null) =>
	seedOrg({ creditsRemaining: 100, stripeCustomerId: 'cus_1', autoTopupEnabled: 1, autoTopupState: 'idle', autoTopupConsentedAt: consentMinute === null ? null : minutes(consentMinute) });

// Stripe reports a running total, which can only grow with time.
const refundsArb = fc
	.tuple(fc.uniqueArray(fc.integer({ min: 1, max: 20 }), { minLength: 4, maxLength: 4 }), fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 4, maxLength: 4 }))
	.map(([times, totals]) => {
		const sortedTimes = [...times].sort((a, b) => a - b);
		const sortedTotals = [...totals].sort((a, b) => a - b);
		return sortedTimes.map((time, i) => ({ time, amount: sortedTotals[i] * 100 }));
	});

test('whatever order refund events arrive in, the newest refund decides and replays change nothing', async () => {
	await fc.assert(
		fc.asyncProperty(refundsArb, fc.array(fc.nat(3), { minLength: 1, maxLength: 6 }), fc.option(fc.integer({ min: 0, max: 21 })), async (refunds, deliveries, consent) => {
			await enabledOrg(consent);
			let latest = 0;
			let total = 0;
			for (const index of deliveries) {
				const refund = refunds[index];
				await pauseForObservedStripeRefund(db, 'org-1', 'ch', refund.amount, minutes(refund.time));
				latest = Math.max(latest, refund.time);
				total = Math.max(total, refund.amount);
				expect(await db.select().from(stripeRefundObservations).get()).toMatchObject({ refundedAmountCents: total, occurredAt: minutes(latest), orgId: 'org-1' });
				// Only consent given after every refund keeps charging on.
				expect((await orgRow()).autoTopupEnabled).toBe(consent !== null && consent > latest ? 1 : 0);
			}
			const version = (await orgRow()).autoTopupPausedAt;
			await pauseForObservedStripeRefund(db, 'org-1', 'ch', total, minutes(latest));
			await pauseForObservedStripeRefund(db, 'org-1', 'ch', total);
			expect((await orgRow()).autoTopupPausedAt).toBe(version);
		}),
		{ numRuns: 100 }
	);
});

test('each new refund moves the pause version forward, and a repeated one keeps it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 6 }), async (charges) => {
			await enabledOrg(null);
			const seen = new Set<number>();
			let version = '';
			for (const charge of charges) {
				await pauseForObservedStripeRefund(db, 'org-1', `ch-${charge}`, 100, minutes(charge));
				const next = (await orgRow()).autoTopupPausedAt!;
				if (seen.has(charge)) expect(next).toBe(version);
				else expect(next > version).toBe(true);
				version = next;
				seen.add(charge);
			}
		}),
		{ numRuns: 100 }
	);
});

test('a refund seen before its grant landed stops charging when the grant lands, unless it was itself a top-up', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('purchase' as const, 'adjust' as const, 'auto_topup' as const), fc.integer({ min: -100, max: 100 }).filter((delta) => delta !== 0), async (reason, delta) => {
			await enabledOrg(null);
			await pauseForObservedStripeRefund(db, undefined, 'ch', 100, at(0));
			await applyLedgerDelta(db, { orgId: 'org-1', delta, reason, refType: 'charge', refId: 'ref', chargeId: 'ch' });
			expect((await orgRow()).autoTopupEnabled).toBe(delta > 0 && reason !== 'auto_topup' ? 0 : 1);
		}),
		{ numRuns: 100 }
	);
});

const topupArb = fc.uniqueArray(fc.record({ minute: fc.integer({ min: 0, max: 20 }), refunded: fc.boolean() }), { maxLength: 5, selector: (topup) => topup.minute });

test('every other top-up granted since the refund is queued for recovery once, whatever consent says', async () => {
	await fc.assert(
		fc.asyncProperty(topupArb, fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: 20 }), fc.option(fc.integer({ min: 0, max: 21 })), async (topups, refundedAt, earlier, consent) => {
			await enabledOrg(consent);
			for (const [n, topup] of topups.entries()) {
				await db.insert(creditTransactions).values({ orgId: 'org-1', delta: 100, reason: 'auto_topup', refType: 'payment_intent', refId: `pi-${n}`, paymentIntentId: `pi-${n}`, chargeId: topup.refunded ? 'ch' : `ch-${n}`, createdAt: minutes(topup.minute) });
			}
			const owed = (since: number) => topups.flatMap((topup, n) => (!topup.refunded && topup.minute >= since ? [`pi-${n}`] : [])).sort();
			const queued = async () => (await recoveries()).map((row) => row.paymentIntentId).sort();
			await pauseForObservedStripeRefund(db, 'org-1', 'ch', 100, minutes(refundedAt));
			await pauseForObservedStripeRefund(db, 'org-1', 'ch', 100, minutes(refundedAt));
			expect(await queued()).toEqual(owed(refundedAt));
			// An earlier event for the same charge reveals the replacements before it.
			const first = Math.min(refundedAt, earlier);
			await pauseForObservedStripeRefund(db, 'org-1', 'ch', 50, minutes(first));
			expect(await queued()).toEqual(owed(first));
			for (const row of await recoveries()) expect(row.refundOccurredAt).toBe(minutes(first));
		}),
		{ numRuns: 100 }
	);
});

test('a pause while a charge is being made records it for recovery, closed only if it was never sent', async () => {
	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), fc.constantFrom('none', 'this attempt', 'an earlier attempt'), async (inFlight, claimed, submitted, refunded) => {
			await enabledOrg(null);
			await db.update(organizations).set({
				autoTopupState: inFlight ? 'in_flight' : 'idle',
				autoTopupAttemptAt: claimed ? minutes(2) : null,
				autoTopupLastAttemptAt: minutes(1),
				autoTopupSubmittedAt: submitted ? minutes(3) : null
			});
			const payment = refunded === 'none' ? undefined : { id: 'pi_1', metadata: { auto_topup_attempt_at: minutes(refunded === 'this attempt' ? 1 : 0) } };
			await pauseForObservedStripeRefund(db, 'org-1', 'ch', 100, minutes(5), payment);
			const open = await recoveries();
			expect(await orgRow()).toMatchObject({ autoTopupEnabled: 0, autoTopupState: 'disabled', autoTopupPauseReason: 'refund', autoTopupAttemptAt: null, autoTopupSubmittedAt: null });
			expect(open.map((row) => [row.attemptAt, row.customerId, row.resolvedAt !== null])).toEqual(
				// The refunded payment is the attempt itself: nothing is left to recover.
				(inFlight || claimed) && refunded !== 'this attempt' ? [[minutes(claimed ? 2 : 1), 'cus_1', claimed && !submitted]] : []
			);
		}),
		{ numRuns: 100 }
	);
});

test('a refund that reaches us after its organization was erased writes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^pi_[a-z0-9]{6}$/), fc.boolean(), fc.boolean(), async (paymentIntent, erased, named) => {
			await enabledOrg(null);
			await db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt: `completed:${paymentIntent}`, paymentIntentId: paymentIntent, resolvedAt: at(0) });
			if (erased) await db.delete(organizations);
			// A refund that names no payment cannot be traced to an erased owner.
			await pauseForObservedStripeRefund(db, undefined, 'ch', 100, at(0), named ? { id: paymentIntent, metadata: null } : undefined);
			expect(await db.select().from(stripeRefundObservations)).toHaveLength(erased && named ? 0 : 1);
		}),
		{ numRuns: 100 }
	);
});
