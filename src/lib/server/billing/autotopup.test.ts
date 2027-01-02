import { format } from 'node:util';
import { eq } from 'drizzle-orm';
import { LibsqlError } from '@libsql/client';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { STRIPE_SECRET_KEY: 'sk_test' } as Record<string, string | undefined>,
	stripe: {
		paymentIntents: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn(), cancel: vi.fn() },
		refunds: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn() },
		charges: { list: vi.fn() }
	}
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/stripe/client', () => ({ getStripe: () => mocks.stripe }));

import { creditTransactions, organizations, stripeAutoTopupRecoveries, stripeRefundObservations, stripeSubscriptionPeriods } from '$lib/server/db/schema';
import { DAY_MS, setupTestDb, statementSql, testDb, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
import { CronDiagnostics, describeCronFailure } from '../../../../scripts/lib/cron-diagnostics.mjs';
import { bundleById } from '$lib/server/stripe/bundles';
import { getCredits, pauseAutoTopupForRefund } from './ledger';
import { grantAutoTopupCredits, handleAutoTopupFailure, maybeTriggerAutoTopUp, reconcileAutoTopup, recordAutoTopupFailure, stripeErrorCode, sweepAutoTopUp } from './autotopup';
import { recoverPausedTopup, sweepPausedTopups } from './autoTopupRecovery';

const TABLES = ['organizations', 'credit_transactions', 'stripe_events', 'stripe_subscription_periods', 'stripe_auto_topup_recoveries', 'stripe_refund_observations', 'stripe_dispute_reversals'];
setupTestDb(TABLES);

const HOUR = 3_600_000;
const COOLDOWN = 24 * HOUR;
const SECRETS = /test-secret|org-1|cus_org|pm_org|select |update "/;
const iso = (ms: number) => new Date(ms).toISOString();
const nowSeconds = () => Math.floor(Date.now() / 1000);

type Intent = { id: string; key: string; customer: string; amount: number; status: string; created: number; metadata: Record<string, string>; refunded: number };
let intents: Intent[] = [];
let createFailure: unknown;
let pageSize = 100;

function addIntent(values: Partial<Intent>): Intent {
	const intent = { id: `pi_${intents.length + 1}`, key: '', customer: 'cus_org-1', amount: 2040, status: 'succeeded', created: nowSeconds(), metadata: {}, refunded: 0, ...values };
	intents.push(intent);
	return intent;
}
const chargeOf = (intent: Intent) => ({ id: `ch_${intent.id}`, payment_intent: intent.id, amount: intent.amount, amount_refunded: intent.refunded, created: intent.created });
const intentById = (id: string) => intents.find((intent) => intent.id === id)!;

/** A Stripe account with real idempotency, paging, cancellation and refunds. */
function resetStripe(): void {
	intents = [];
	createFailure = undefined;
	pageSize = 100;
	for (const group of Object.values(mocks.stripe)) for (const fn of Object.values(group)) fn.mockReset();
	const { paymentIntents, refunds, charges } = mocks.stripe;
	paymentIntents.create.mockImplementation(async (params: { customer: string; amount: number; metadata: Record<string, string> }, { idempotencyKey }: { idempotencyKey: string }) => {
		if (createFailure) throw createFailure;
		return intents.find((intent) => intent.key === idempotencyKey) ?? addIntent({ key: idempotencyKey, customer: params.customer, amount: params.amount, metadata: params.metadata });
	});
	paymentIntents.retrieve.mockImplementation(async (id: string) => intentById(id));
	paymentIntents.list.mockImplementation(async ({ customer, created, starting_after }: { customer: string; created: { gte: number }; starting_after?: string }) => {
		const rows = intents.filter((intent) => intent.customer === customer && intent.created >= created.gte);
		const start = starting_after ? rows.findIndex((intent) => intent.id === starting_after) + 1 : 0;
		return { data: rows.slice(start, start + pageSize), has_more: start + pageSize < rows.length };
	});
	paymentIntents.cancel.mockImplementation(async (id: string) => Object.assign(intentById(id), { status: 'canceled' }));
	charges.list.mockImplementation(async ({ payment_intent }: { payment_intent: string }) => ({ data: [chargeOf(intentById(payment_intent))] }));
	refunds.create.mockImplementation(async ({ payment_intent }: { payment_intent: string }) => {
		const intent = intentById(payment_intent);
		intent.refunded = intent.amount;
		return { id: `re_${payment_intent}`, status: 'succeeded' };
	});
	refunds.list.mockImplementation(async ({ charge }: { charge: string }) => {
		const intent = intentById(charge.slice(3));
		return { data: [{ id: `re_${intent.id}`, amount: intent.refunded, status: 'succeeded' }], has_more: false };
	});
}
const refundedIds = () => mocks.stripe.refunds.create.mock.calls.map(([params]) => params.payment_intent).sort();

let errors: ReturnType<typeof vi.spyOn>;
const logged = () => format(...errors.mock.calls.flat());

async function reset(): Promise<void> {
	vi.useRealTimers();
	await wipeTables(TABLES);
	resetStripe();
	errors.mockClear();
	mocks.env.STRIPE_SECRET_KEY = 'sk_test';
}

beforeEach(() => {
	errors = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'info').mockImplementation(() => {});
	resetStripe();
	mocks.env.STRIPE_SECRET_KEY = 'sk_test';
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function freezeAt(ms: number): void {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(ms);
}

async function seedOrg(values: Partial<typeof organizations.$inferInsert> = {}): Promise<void> {
	const id = values.id ?? 'org-1';
	await testDb().db.insert(organizations).values({
		id, name: id, creditsRemaining: 0, autoTopupEnabled: 1, autoTopupBundle: 'credits_500', autoTopupThreshold: 100,
		autoTopupState: 'idle', autoTopupFailures: 0, stripeCustomerId: `cus_${id}`, stripeDefaultPmId: `pm_${id}`, ...values
	});
}
const orgRow = async (id = 'org-1') => (await testDb().db.select().from(organizations).where(eq(organizations.id, id)).get())!;
const recoveries = () => testDb().db.select().from(stripeAutoTopupRecoveries).orderBy(stripeAutoTopupRecoveries.id);
const grantRow = (paymentIntentId: string, createdAt?: string, orgId = 'org-1') =>
	testDb().db.insert(creditTransactions).values({ orgId, delta: 100, reason: 'auto_topup', refType: 'payment_intent', refId: paymentIntentId, paymentIntentId, chargeId: `ch_${paymentIntentId}`, createdAt });
const metadataFor = (attemptAt?: string, extra: Record<string, string> = {}) => ({ type: 'auto_topup', org_id: 'org-1', bundle: 'credits_500', ...(attemptAt ? { auto_topup_attempt_at: attemptAt } : {}), ...extra });

/** Runs `action` just before, or just after, the first statement that matches. */
function interleave(match: RegExp, action: () => Promise<unknown>, when: 'before' | 'after' = 'before'): () => void {
	const client = testDb().client;
	const execute = client.execute.bind(client);
	let done = false;
	const spy = vi.spyOn(client, 'execute').mockImplementation((async (statement: Parameters<typeof execute>[0]) => {
		if (done || !match.test(statementSql(statement))) return execute(statement);
		done = true;
		if (when === 'before') await action();
		const result = await execute(statement);
		if (when === 'after') await action();
		return result;
	}) as never);
	return () => spy.mockRestore();
}
const CAP_COUNT = /count\(.*credit_transactions/i;
const CLAIM = /^update "organizations".*CASE WHEN.*returning/is;

const usually = <T>(good: fc.Arbitrary<T>, other: fc.Arbitrary<T>) => fc.oneof({ weight: 6, arbitrary: good }, { weight: 1, arbitrary: other });

const eligibilityArb = fc.record({
	month: fc.nat(40),
	day: fc.integer({ min: 2, max: 28 }),
	hour: fc.nat(23),
	plan: usually(fc.constantFrom('free', 'hosted'), fc.constant('lifetime')),
	enabled: usually(fc.constant(1), fc.constantFrom(0, null)),
	purchased: usually(fc.constantFrom(null, 0, 49, 99), fc.constantFrom(100, 101)),
	threshold: usually(fc.constantFrom(null, 100, 101), fc.constantFrom(0, 1)),
	periods: fc.array(fc.record({ status: usually(fc.constant('paid'), fc.constantFrom('refunded', 'void')), current: usually(fc.constant(true), fc.constant(false)), included: fc.constantFrom(1, 50, 100), consumed: fc.constantFrom(0, 1) }), { maxLength: 2 }),
	state: usually(fc.constant('idle'), fc.constantFrom('disabled', 'in_flight')),
	sinceLast: usually(fc.constantFrom(null, COOLDOWN, 2 * COOLDOWN), fc.constantFrom(0, COOLDOWN - 1)),
	customer: usually(fc.constant(true), fc.constant(false)),
	card: usually(fc.constant(true), fc.constant(false)),
	bundle: usually(fc.constantFrom('credits_500', 'credits_2000'), fc.constantFrom('credits_100', 'unknown', null)),
	today: usually(fc.constant(0), fc.constant(1)),
	earlierThisMonth: usually(fc.constantFrom(0, 29), fc.constant(30)),
	lastMonth: fc.constantFrom(0, 31)
});

test('an unmetered or card-disabled org is skipped without asking Stripe anything, whatever attempt it left behind', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom({ plan: 'lifetime' }, { autoTopupState: 'disabled' }), fc.integer({ min: 1, max: 100 * HOUR }), async (blocked, age) => {
			await reset();
			const attempt = iso(Date.now() - age);
			await seedOrg({ creditsRemaining: 0, autoTopupLastAttemptAt: attempt, autoTopupAttemptAt: attempt, ...blocked });
			const before = await orgRow();
			expect(await maybeTriggerAutoTopUp('org-1')).toBe(false);
			for (const call of [mocks.stripe.paymentIntents.list, mocks.stripe.paymentIntents.retrieve, mocks.stripe.paymentIntents.create]) expect(call).not.toHaveBeenCalled();
			expect(await orgRow()).toEqual(before);
		}),
		{ numRuns: 100 }
	);
});

test('the saved card is charged exactly when every guard allows it, once, for the chosen bundle', async () => {
	await fc.assert(
		fc.asyncProperty(eligibilityArb, async (setup) => {
			await reset();
			const now = Date.UTC(2030, setup.month, setup.day, setup.hour);
			freezeAt(now);
			const lastAttempt = setup.sinceLast === null ? null : iso(now - setup.sinceLast);
			await seedOrg({ plan: setup.plan, autoTopupEnabled: setup.enabled, creditsRemaining: setup.purchased, autoTopupThreshold: setup.threshold, autoTopupState: setup.state, autoTopupBundle: setup.bundle, autoTopupLastAttemptAt: lastAttempt, ...(setup.customer ? {} : { stripeCustomerId: null }), ...(setup.card ? {} : { stripeDefaultPmId: null }) });
			for (const [n, period] of setup.periods.entries()) {
				await testDb().db.insert(stripeSubscriptionPeriods).values({ orgId: 'org-1', subscriptionId: 'sub', invoiceId: `in_${n}`, periodKey: `period_${n}`, periodStart: iso(now - 3 * DAY_MS), periodEnd: iso(period.current ? now + DAY_MS : now - DAY_MS), includedCredits: period.included, consumedCredits: period.consumed, status: period.status });
			}
			const date = new Date(now);
			const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
			const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
			const grants = [[setup.today, dayStart], [setup.earlierThisMonth, monthStart], [setup.lastMonth, monthStart - 1]];
			for (const [group, [count, at]] of grants.entries()) {
				for (let n = 0; n < count; n++) await grantRow(`pi_${group}_${n}`, iso(at));
			}
			const before = await orgRow();

			const allowance = setup.periods.filter((period) => period.status === 'paid' && period.current).reduce((sum, period) => sum + period.included - period.consumed, 0);
			const wanted = setup.plan !== 'lifetime' && setup.enabled === 1 && (setup.purchased ?? 0) + allowance < (setup.threshold ?? 100);
			const ready = wanted && setup.state === 'idle' && setup.customer && setup.card && (setup.sinceLast === null || setup.sinceLast >= COOLDOWN) && setup.today === 0 && setup.today + setup.earlierThisMonth < 30;
			const charged = ready && (setup.bundle === 'credits_500' || setup.bundle === 'credits_2000');

			expect(await maybeTriggerAutoTopUp('org-1')).toBe(charged);
			expect(mocks.stripe.paymentIntents.create).toHaveBeenCalledTimes(charged ? 1 : 0);
			if (setup.plan === 'lifetime' && setup.enabled === 1) expect(logged()).toContain('unmetered');
			if (wanted && setup.state === 'disabled') expect(logged()).toContain('disabled');
			if (ready && !charged) expect(logged()).toContain('bundle');
			if (!charged) {
				expect(await orgRow()).toEqual(before);
			} else {
				const [params, options] = mocks.stripe.paymentIntents.create.mock.calls[0];
				expect(params).toEqual({ amount: bundleById(setup.bundle!).priceCents, currency: 'usd', customer: 'cus_org-1', payment_method: 'pm_org-1', off_session: true, confirm: true, metadata: { type: 'auto_topup', org_id: 'org-1', bundle: setup.bundle, auto_topup_attempt_day: iso(now).slice(0, 10), auto_topup_attempt_at: iso(now) } });
				expect(options).toEqual({ idempotencyKey: `autotopup:cus_org-1:${iso(now)}` });
				expect(await orgRow()).toMatchObject({ autoTopupState: 'in_flight', autoTopupAttemptAt: iso(now), autoTopupLastAttemptAt: iso(now), autoTopupSubmittedAt: iso(now) });
			}
		}),
		{ numRuns: 250 }
	);
});

test('a change landing between the eligibility check and the charge stops the charge', async () => {
	const beforeClaim: Partial<typeof organizations.$inferInsert>[] = [{ creditsRemaining: 5000 }, { autoTopupEnabled: 0 }, { autoTopupBundle: 'credits_2000' }, { plan: 'lifetime' }, { autoTopupState: 'in_flight' }, { stripeDefaultPmId: null }, { stripeCustomerId: null }];
	const afterClaim: Partial<typeof organizations.$inferInsert>[] = [{ autoTopupEnabled: 0 }, { autoTopupState: 'disabled' }, { autoTopupState: 'idle' }, { autoTopupLastAttemptAt: iso(0) }];
	const raceArb = fc.oneof(
		fc.record({ change: fc.constantFrom(...beforeClaim), match: fc.constant(CAP_COUNT), when: fc.constant('before' as const) }),
		fc.record({ change: fc.constantFrom(...afterClaim), match: fc.constant(CLAIM), when: fc.constant('after' as const) })
	);
	// A subscription allowance that arrives in time counts as balance.
	const allowanceArb = fc.integer({ min: 100, max: 100_000 }).map((included) => ({ included }));
	await fc.assert(
		fc.asyncProperty(fc.oneof({ weight: 4, arbitrary: raceArb }, { weight: 1, arbitrary: allowanceArb }), async (race) => {
			await reset();
			await seedOrg();
			const arrive = () => testDb().db.insert(stripeSubscriptionPeriods).values({ orgId: 'org-1', subscriptionId: 'sub', invoiceId: 'in', periodKey: 'p', periodStart: iso(Date.now() - DAY_MS), periodEnd: iso(Date.now() + DAY_MS), includedCredits: 'included' in race ? race.included : 0, consumedCredits: 0, status: 'paid' });
			const restore = 'included' in race ? interleave(CAP_COUNT, arrive) : interleave(race.match, () => testDb().db.update(organizations).set(race.change), race.when);
			expect(await maybeTriggerAutoTopUp('org-1')).toBe(false);
			restore();
			expect(mocks.stripe.paymentIntents.create).not.toHaveBeenCalled();
			if ('change' in race) expect(await orgRow()).toMatchObject({ autoTopupState: 'idle', ...race.change });
		}),
		{ numRuns: 100 }
	);
});

test('a deployment without a Stripe key fails before any claim', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(undefined, ''), fc.nat(99), fc.nat(4), async (key, credits, failures) => {
			await reset();
			await seedOrg({ creditsRemaining: credits, autoTopupFailures: failures });
			const before = await orgRow();
			mocks.env.STRIPE_SECRET_KEY = key;
			await expect(maybeTriggerAutoTopUp('org-1')).rejects.toThrow('STRIPE_SECRET_KEY is not configured');
			expect(await orgRow()).toEqual(before);
			expect(mocks.stripe.paymentIntents.create).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

const FAILURES = {
	declines: [{ type: 'StripeCardError', code: 'card_declined', decline_code: 'generic_decline' }, { type: 'card_error', code: 'card_declined' }, { type: 'StripeError', code: 'expired_card', raw: { type: 'card_error' } }],
	'needs auth': [{ code: 'authentication_required' }, { code: 'requires_action' }, { code: 'authentication_not_handled' }, { type: 'StripeCardError', code: 'card_declined', decline_code: 'authentication_required' }, { code: 'payment_intent_authentication_required' }],
	outage: [new Error('test-secret timeout'), { type: 'StripeAPIError', statusCode: 500 }, { type: 'api_error', code: 'api_error' }, { type: 'StripeInvalidRequestError', statusCode: 400, raw: { payment_intent: { id: 'pi_maybe' } } }, { type: 'StripeInvalidRequestError', statusCode: 404 }],
	rejected: [{ type: 'StripeInvalidRequestError', statusCode: 400, code: 'amount_too_small' }]
};
const stepArb = fc.record({
	outcome: fc.constantFrom('succeeds' as const, 'declines' as const, 'needs auth' as const, 'outage' as const, 'outage' as const, 'rejected' as const),
	variant: fc.nat(4),
	wait: fc.constantFrom(60_000, 25 * HOUR)
});

test('only card failures count against the card; an unknown outcome retries the very same attempt', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 8 }), async (steps) => {
			await reset();
			// Far enough ahead that no recorded grant falls inside today's cap.
			let now = Date.now() + 40 * DAY_MS;
			freezeAt(now);
			await seedOrg();
			let failures = 0;
			let disabled = false;
			let cooldownUntil = 0;
			let pending: { at: number; call: unknown[] } | null = null;
			const seenKeys = new Set<string>();
			const create = mocks.stripe.paymentIntents.create;

			for (const { outcome, variant, wait } of steps) {
				now += wait;
				vi.setSystemTime(now);
				createFailure = outcome === 'succeeds' ? undefined : FAILURES[outcome][variant % FAILURES[outcome].length];
				const due = !disabled && now >= cooldownUntil;
				const sent = create.mock.calls.length;
				errors.mockClear();
				expect(await maybeTriggerAutoTopUp('org-1')).toBe(due && outcome === 'succeeds');
				expect(logged()).not.toContain('test-secret');
				expect(create.mock.calls).toHaveLength(sent + (due ? 1 : 0));
				if (!due) continue;
				const call = create.mock.calls.at(-1)!;
				const reused: boolean = pending !== null && now - pending.at <= 72 * HOUR;
				if (reused) expect(call).toEqual(pending!.call);
				else expect(seenKeys.has(call[1].idempotencyKey)).toBe(false);
				seenKeys.add(call[1].idempotencyKey);
				const attemptAt: number = reused ? pending!.at : now;

				pending = null;
				cooldownUntil = 0;
				if (outcome === 'succeeds') {
					expect(await grantAutoTopupCredits('org-1', intents.at(-1)!)).toBe(true);
					await testDb().db.update(organizations).set({ creditsRemaining: 0 });
					failures = 0;
					cooldownUntil = attemptAt + COOLDOWN;
				} else if (outcome === 'declines' || outcome === 'needs auth') {
					failures += 1;
					disabled = outcome === 'needs auth' || failures >= 2;
					cooldownUntil = now + COOLDOWN;
				} else if (outcome === 'outage') {
					pending = { at: attemptAt, call };
				}
				const row = await orgRow();
				expect(row).toMatchObject({ autoTopupState: disabled ? 'disabled' : 'idle', autoTopupFailures: failures, autoTopupAttemptAt: pending ? iso(pending.at) : null });
				if (outcome === 'outage' || outcome === 'rejected') {
					expect(row.autoTopupLastAttemptAt).toBeNull();
					expect(errors).toHaveBeenCalledWith(expect.stringContaining('auto top-up infra failure'));
				}
			}
			expect(logged()).not.toContain('test-secret');
		})
	);
});

test('an outage that lands after the webhook already recorded the failure keeps that record', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 500, max: 599 }), fc.constantFrom('authentication_required', 'card_declined'), fc.nat(1), async (statusCode, reason, earlier) => {
			await reset();
			await seedOrg({ autoTopupFailures: earlier });
			let recorded: Awaited<ReturnType<typeof orgRow>> | undefined;
			mocks.stripe.paymentIntents.create.mockImplementationOnce(async () => {
				await recordAutoTopupFailure('org-1', reason);
				recorded = await orgRow();
				throw { type: 'StripeAPIError', statusCode };
			});
			expect(await maybeTriggerAutoTopUp('org-1')).toBe(false);
			const after = await orgRow();
			expect(after).toMatchObject({ autoTopupState: recorded!.autoTopupState, autoTopupFailures: earlier + 1, autoTopupLastAttemptAt: expect.any(String) });
		}),
		{ numRuns: 100 }
	);
});

const webhookArb = fc.record({
	state: fc.constantFrom('idle', 'in_flight', 'in_flight', 'disabled'),
	failures: fc.nat(2),
	claimed: usually(fc.constant(true), fc.constant(false)),
	ours: usually(fc.constant('ours'), fc.constantFrom('not a top-up', 'no org')),
	declineCode: fc.option(fc.constantFrom('authentication_required', 'insufficient_funds')),
	code: fc.option(fc.constantFrom('card_declined', 'authentication_not_handled', 'requires_action')),
	// How far the failed payment was created from the current claim, if Stripe says.
	drift: fc.constantFrom(null, 0, 59_000, -59_000, 61_000, -61_000, -2 * DAY_MS),
	deliveries: fc.integer({ min: 1, max: 3 })
});

test('a payment_failed webhook counts once, and only against the claim it belongs to', async () => {
	await fc.assert(
		fc.asyncProperty(webhookArb, async (setup) => {
			await reset();
			const claimedAt = nowSeconds() * 1000;
			await seedOrg({ autoTopupState: setup.state, autoTopupFailures: setup.failures, autoTopupLastAttemptAt: setup.claimed ? iso(claimedAt) : null, autoTopupAttemptAt: iso(claimedAt), autoTopupSubmittedAt: iso(claimedAt) });
			const before = await orgRow();
			mocks.stripe.paymentIntents.retrieve.mockResolvedValue({
				id: 'pi_9',
				metadata: setup.ours === 'not a top-up' ? {} : setup.ours === 'no org' ? { type: 'auto_topup' } : { type: 'auto_topup', org_id: 'org-1' },
				created: setup.drift === null ? undefined : (claimedAt + setup.drift) / 1000,
				last_payment_error: { code: setup.code ?? undefined, decline_code: setup.declineCode ?? undefined }
			});
			for (let n = 0; n < setup.deliveries; n++) await handleAutoTopupFailure('pi_9');

			const counted = setup.ours === 'ours' && setup.state === 'in_flight' && !(setup.drift !== null && setup.claimed && Math.abs(setup.drift) > 60_000);
			if (!counted) {
				expect(await orgRow()).toEqual(before);
			} else {
				const code = setup.declineCode ?? setup.code ?? 'payment_failed';
				const needsAuth = ['authentication_required', 'authentication_not_handled', 'requires_action'].includes(code);
				expect(await orgRow()).toMatchObject({ autoTopupFailures: setup.failures + 1, autoTopupState: needsAuth || setup.failures + 1 >= 2 ? 'disabled' : 'idle', autoTopupAttemptAt: null, autoTopupSubmittedAt: null });
			}
		}),
		{ numRuns: 200 }
	);
});

test('a failure cannot clear a claim that replaced the one it read', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 61_000, max: 30 * DAY_MS }), async (gap) => {
			await reset();
			const previous = Date.now() - gap;
			await seedOrg({ autoTopupState: 'in_flight', autoTopupLastAttemptAt: iso(previous) });
			const next = iso(previous + gap);
			const restore = interleave(/^update "organizations".*auto_topup_failures/is, () => testDb().db.update(organizations).set({ autoTopupLastAttemptAt: next, autoTopupAttemptAt: next }));
			await recordAutoTopupFailure('org-1', 'card_declined', previous);
			restore();
			expect(await orgRow()).toMatchObject({ autoTopupState: 'in_flight', autoTopupLastAttemptAt: next, autoTopupAttemptAt: next, autoTopupFailures: 0 });
		}),
		{ numRuns: 100 }
	);
});

test('a Stripe error is named by its decline reason, then its code, then its message', () => {
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	fc.assert(
		fc.property(fc.string(), fc.string(), fc.oneof(fc.integer(), fc.boolean(), fc.array(fc.integer())), (first, second, plain) => {
			expect(stripeErrorCode({ decline_code: first, code: second })).toBe(first);
			expect(stripeErrorCode({ code: second, decline_code: plain })).toBe(second);
			expect(stripeErrorCode(Object.assign(new Error(first), { code: second }))).toBe(second);
			expect(stripeErrorCode(new Error(first))).toBe(first);
			expect(stripeErrorCode(plain)).toBe(JSON.stringify(plain));
		})
	);
	for (const unserializable of [circular, 1n, undefined, () => {}]) expect(stripeErrorCode(unserializable)).toBe('unknown_error');
});

const grantArb = fc.record({
	plan: usually(fc.constant('free'), fc.constant('lifetime')),
	state: fc.constantFrom('idle', 'in_flight', 'disabled'),
	status: usually(fc.constant('succeeded'), fc.constantFrom('processing', 'requires_action', undefined)),
	type: usually(fc.constant('auto_topup'), fc.constantFrom('checkout', undefined)),
	org: usually(fc.constant('org-1'), fc.constantFrom('org-2', undefined)),
	bundle: usually(fc.constantFrom('credits_500', 'credits_2000', 'credits_100'), fc.constant(undefined)),
	// How the payment identifies the attempt that the org's claim is for.
	link: fc.constantFrom('same attempt', 'earlier attempt', 'created nearby', 'created long before', 'nothing'),
	alreadyGranted: usually(fc.constant(false), fc.constant(true)),
	deliveries: fc.integer({ min: 1, max: 3 })
});

test('a payment grants its bundle once and releases only its own claim; an unmetered org is refunded instead', async () => {
	await fc.assert(
		fc.asyncProperty(grantArb, async (setup) => {
			await reset();
			const claimedAt = iso(nowSeconds() * 1000);
			await seedOrg({ plan: setup.plan, creditsRemaining: 7, autoTopupState: setup.state, autoTopupFailures: 1, autoTopupLastAttemptAt: claimedAt, autoTopupAttemptAt: claimedAt, autoTopupSubmittedAt: claimedAt });
			if (setup.alreadyGranted) await grantRow('pi_1');
			const created = nowSeconds();
			const metadata = Object.fromEntries(Object.entries({
				type: setup.type, org_id: setup.org, bundle: setup.bundle,
				auto_topup_attempt_at: setup.link === 'same attempt' ? claimedAt : setup.link === 'earlier attempt' ? iso(Date.parse(claimedAt) - HOUR) : undefined
			}).filter(([, value]) => value !== undefined)) as Record<string, string>;
			const intent = addIntent({ id: 'pi_1', status: setup.status, metadata, created: setup.link === 'created long before' ? created - 172_800 : setup.link === 'nothing' ? (undefined as never) : created });
			const before = await orgRow();

			const results: boolean[] = [];
			for (let n = 0; n < setup.deliveries; n++) results.push(await grantAutoTopupCredits('org-1', intent));

			const valid = setup.status === 'succeeded' && setup.type === 'auto_topup' && setup.org === 'org-1' && setup.bundle !== undefined;
			if (!valid) {
				expect(results).not.toContain(true);
				expect(await orgRow()).toEqual(before);
			} else {
				const granted = !setup.alreadyGranted && setup.plan !== 'lifetime';
				const refunded = !setup.alreadyGranted && setup.plan === 'lifetime';
				expect(results).toEqual([granted, ...Array(setup.deliveries - 1).fill(false)]);
				expect(await getCredits('org-1')).toBe(7 + (granted ? bundleById(setup.bundle!).credits : 0));
				expect(refundedIds()).toEqual(refunded ? Array(setup.deliveries).fill('pi_1') : []);
				for (const [params, options] of mocks.stripe.refunds.create.mock.calls) {
					expect(params).toEqual({ payment_intent: 'pi_1', metadata: { reason: 'ungrantable', org_id: 'org-1' } });
					expect(options).toEqual({ idempotencyKey: 'refund:ungrantable:pi_1' });
				}
				const own = setup.link === 'same attempt' || setup.link === 'created nearby';
				// A redelivery of an already-granted payment leaves an idle org alone.
				const released = granted ? own || setup.state === 'idle' : own && (refunded || setup.state !== 'idle');
				expect(await orgRow()).toMatchObject(
					released
						? { autoTopupState: setup.state === 'disabled' ? 'disabled' : 'idle', autoTopupFailures: 0, autoTopupAttemptAt: null, autoTopupSubmittedAt: null }
						: { autoTopupState: setup.state, autoTopupFailures: 1, autoTopupAttemptAt: claimedAt, autoTopupSubmittedAt: claimedAt }
				);
			}
		}),
		{ numRuns: 250 }
	);
});

const listedArb = fc.record({
	ours: usually(fc.constant(true), fc.constant(false)),
	status: fc.constantFrom('succeeded', 'canceled', 'requires_payment_method', 'requires_confirmation', 'requires_action', 'processing', 'requires_capture', 'requires_future_thing', undefined)
});

test('reconciliation grants every lost success and defers a new charge while an old payment can still settle', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(listedArb, { maxLength: 5 }), async (listed) => {
			const attemptAt = iso(Date.now() - 25 * HOUR);
			for (const via of ['reconcile', 'charge'] as const) {
				await reset();
				await seedOrg({ autoTopupAttemptAt: attemptAt, autoTopupLastAttemptAt: attemptAt, autoTopupSubmittedAt: attemptAt });
				for (const item of listed) {
					addIntent({ status: item.status, metadata: item.ours ? metadataFor(attemptAt, { bundle: 'credits_100' }) : { type: 'checkout_credits', org_id: 'org-1' } });
				}
				const ours = listed.filter((item) => item.ours);
				const unknown = ours.some((item) => item.status === 'requires_future_thing' || item.status === undefined);
				const recovered = ours.filter((item) => item.status === 'succeeded').length;
				const open = ours.filter((item) => !['succeeded', 'canceled', 'requires_future_thing', undefined].includes(item.status));
				const settling = open.some((item) => item.status !== 'requires_payment_method');

				if (via === 'reconcile') {
					if (unknown) await expect(reconcileAutoTopup('org-1')).rejects.toThrow('unrecognized PaymentIntent status');
					else expect(await reconcileAutoTopup('org-1')).toEqual({ recovered, inFlight: open.length > 0, settling });
					expect(mocks.stripe.paymentIntents.list).toHaveBeenCalledWith({ customer: 'cus_org-1', created: { gte: expect.closeTo(nowSeconds() - 7 * 86_400, -2) }, limit: 100 });
				} else {
					if (unknown) await expect(maybeTriggerAutoTopUp('org-1')).rejects.toThrow('unrecognized PaymentIntent status');
					else expect(await maybeTriggerAutoTopUp('org-1')).toBe(!settling && recovered === 0);
					if (unknown || settling || recovered > 0) expect(mocks.stripe.paymentIntents.create).not.toHaveBeenCalled();
				}
				expect(await getCredits('org-1')).toBe(recovered * 100);
			}
		})
	);
	await reset();
	await seedOrg({ stripeCustomerId: null });
	expect(await reconcileAutoTopup('org-1')).toEqual({ recovered: 0, inFlight: false, settling: false });
	expect(mocks.stripe.paymentIntents.list).not.toHaveBeenCalled();
});

const KINDS = ['due', 'stale claim', 'not enabled', 'no card', 'no customer', 'card disabled', 'covered', 'fresh claim', 'retired bundle', 'retired after an attempt', 'retired with lost charge', 'lifetime owed', 'lifetime flag only', 'lifetime processing', 'lifetime long ago'] as const;
type Kind = (typeof KINDS)[number];

async function seedKind(kind: Kind, id: string): Promise<void> {
	const ago = (ms: number) => iso(Date.now() - ms);
	const values: Partial<typeof organizations.$inferInsert> = {
		due: {},
		'stale claim': { autoTopupState: 'in_flight', autoTopupLastAttemptAt: ago(4 * DAY_MS), autoTopupAttemptAt: ago(4 * DAY_MS) },
		'not enabled': { autoTopupEnabled: 0 },
		'no card': { stripeDefaultPmId: null },
		'no customer': { stripeCustomerId: null },
		'card disabled': { autoTopupState: 'disabled' },
		covered: { creditsRemaining: 100 },
		'fresh claim': { autoTopupState: 'in_flight', autoTopupLastAttemptAt: ago(2 * DAY_MS) },
		'retired bundle': { autoTopupBundle: null },
		'retired after an attempt': { autoTopupBundle: null, autoTopupLastAttemptAt: ago(25 * HOUR) },
		'retired with lost charge': { autoTopupBundle: 'credits_100', autoTopupLastAttemptAt: ago(25 * HOUR) },
		'lifetime owed': { plan: 'lifetime', autoTopupEnabled: 0, autoTopupLastAttemptAt: ago(HOUR) },
		'lifetime flag only': { plan: 'lifetime' },
		'lifetime processing': { plan: 'lifetime', autoTopupLastAttemptAt: ago(HOUR) },
		'lifetime long ago': { plan: 'lifetime', autoTopupEnabled: 0, autoTopupLastAttemptAt: ago(8 * DAY_MS) }
	}[kind];
	await seedOrg({ id, ...values });
	const lost = kind === 'retired with lost charge' || kind === 'lifetime owed' || kind === 'lifetime processing';
	if (lost) addIntent({ id: `pi_${id}`, customer: `cus_${id}`, status: kind === 'lifetime processing' ? 'processing' : 'succeeded', created: Math.floor(Date.parse(values.autoTopupLastAttemptAt!) / 1000), metadata: { type: 'auto_topup', org_id: id, bundle: 'credits_100' } });
}

test('repeated bounded sweeps charge every due org exactly once, settle lifetime leftovers first, and charge nobody else', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.constantFrom(...KINDS), { minLength: 1, maxLength: 7 }), fc.integer({ min: 2, max: 5 }), async (kinds, limit) => {
			await reset();
			// One payment that stays unsettled keeps its slot; with two or more slots the rest still advance.
			const world = kinds.filter((kind, i) => kind !== 'lifetime processing' || kinds.indexOf(kind) === i);
			const ids = world.map((_, i) => `org-${i + 1}`);
			for (const [i, kind] of world.entries()) await seedKind(kind, ids[i]);
			const customers = (...wanted: Kind[]) => ids.filter((_, i) => wanted.includes(world[i])).map((id) => `cus_${id}`).sort();
			const due = customers('due', 'stale claim');
			const lifetimeFirst = customers('lifetime owed', 'lifetime flag only', 'lifetime processing').length;
			const charged = () => mocks.stripe.paymentIntents.create.mock.calls.map(([params]) => params.customer).sort();
			const listed: string[] = [];

			for (let round = 0; round <= world.length; round++) {
				const before = charged().length;
				mocks.stripe.paymentIntents.list.mockClear();
				const triggered = await sweepAutoTopUp(limit);
				// A lifetime org is only ever settled, never also considered for a charge.
				for (const customer of customers('lifetime processing')) expect(mocks.stripe.paymentIntents.list.mock.calls.filter(([query]) => query.customer === customer).length).toBeLessThanOrEqual(1);
				for (const [query] of mocks.stripe.paymentIntents.list.mock.calls) listed.push(query.customer);
				expect(triggered).toBe(charged().length - before);
				expect(triggered).toBeLessThanOrEqual(limit);
				if (round === 0) expect(triggered).toBeLessThanOrEqual(Math.max(0, limit - lifetimeFirst));
			}

			expect(charged()).toEqual(due);
			expect(refundedIds()).toEqual(ids.filter((_, i) => world[i] === 'lifetime owed').map((id) => `pi_${id}`));
			for (const [i, kind] of world.entries()) {
				const row = await orgRow(ids[i]);
				if (kind === 'fresh claim') expect(row.autoTopupState).toBe('in_flight');
				if (kind === 'retired after an attempt') expect(row.autoTopupLastAttemptAt).toBeNull();
				if (kind === 'retired with lost charge') expect(row).toMatchObject({ creditsRemaining: 100, autoTopupLastAttemptAt: null });
				if (kind === 'lifetime owed' || kind === 'lifetime flag only') expect(row).toMatchObject({ autoTopupEnabled: 0, autoTopupState: 'idle', autoTopupLastAttemptAt: null });
				if (kind === 'lifetime processing') expect(row.autoTopupLastAttemptAt).not.toBeNull();
				if (kind === 'lifetime long ago') expect(listed).not.toContain(`cus_${ids[i]}`);
			}
			const paused = world.filter((kind) => kind.startsWith('retired')).length;
			if (paused) expect(logged()).toContain(`${paused} organizations paused`);
			else expect(logged()).not.toContain('organizations paused');
		}),
		{ numRuns: 150 }
	);
});

test('the sweep stops at its deadline and leaves the remaining orgs for the next run', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 4 }).chain((orgs) => fc.record({ orgs: fc.constant(orgs), last: fc.integer({ min: 0, max: orgs }), lifetime: fc.boolean() })), async ({ orgs, last, lifetime }) => {
			await reset();
			const start = Date.now();
			freezeAt(start);
			for (let i = 1; i <= orgs; i++) await seedOrg({ id: `org-${i}`, ...(lifetime ? { plan: 'lifetime' } : {}) });
			// Each org's reconciliation costs one minute of the shared budget.
			const list = mocks.stripe.paymentIntents.list.getMockImplementation()!;
			mocks.stripe.paymentIntents.list.mockImplementation(async (query) => {
				vi.advanceTimersByTime(60_000);
				vi.setSystemTime(Date.now() + 60_000);
				return list(query);
			});
			const deadline = last === 0 ? start : start + (last - 1) * 120_000 + 1;
			const triggered = await sweepAutoTopUp(5, deadline);
			expect(mocks.stripe.paymentIntents.list.mock.calls.length).toBeLessThanOrEqual(last);
			expect(triggered).toBe(lifetime ? 0 : last);
		})
	);
});

test('a failure for one org never stops the sweep from charging the others', async () => {
	const outcome = fc.constantFrom('works' as const, 'reconciliation fails' as const, 'card declines' as const, 'charge fails' as const);
	await fc.assert(
		fc.asyncProperty(fc.array(outcome, { minLength: 2, maxLength: 4 }), async (orgs) => {
			await reset();
			const attemptAt = iso(Date.now() - 25 * HOUR);
			for (const i of orgs.keys()) await seedOrg({ id: `org-${i}`, autoTopupLastAttemptAt: attemptAt });
			const kindOf = (customer: string) => orgs[Number(customer.slice('cus_org-'.length))];
			const { paymentIntents } = mocks.stripe;
			const list = paymentIntents.list.getMockImplementation()!;
			paymentIntents.list.mockImplementation(async (query) => {
				if (kindOf(query.customer) === 'reconciliation fails') throw new Error('test-secret');
				return list(query);
			});
			const create = paymentIntents.create.getMockImplementation()!;
			paymentIntents.create.mockImplementation(async (params, options) => {
				if (kindOf(params.customer) === 'card declines') throw Object.assign(new Error('test-secret'), { type: 'StripeCardError', code: 'card_declined' });
				if (kindOf(params.customer) === 'charge fails') throw Object.assign(new Error('test-secret'), { type: 'StripeAPIError', statusCode: 500 });
				return create(params, options);
			});
			const diagnostics = new CronDiagnostics();

			expect(await sweepAutoTopUp(10, Date.now() + 20_000, diagnostics)).toBe(orgs.filter((kind) => kind === 'works').length);
			expect(paymentIntents.create.mock.calls.map(([params]) => params.customer).sort()).toEqual([...orgs.keys()].filter((i) => orgs[i] !== 'reconciliation fails').map((i) => `cus_org-${i}`));
			for (const [i, kind] of orgs.entries()) expect((await orgRow(`org-${i}`)).autoTopupFailures).toBe(kind === 'card declines' ? 1 : 0);
			expect(diagnostics.failures).toHaveLength(orgs.filter((kind) => kind !== 'works').length);
			expect(logged()).not.toContain('test-secret');
		})
	);
});

/** One org due after an earlier attempt, one lifetime leftover, one retired bundle and one paused recovery. */
async function seedBusySweep(): Promise<void> {
	const attemptAt = iso(Date.now() - 25 * HOUR);
	await seedOrg({ autoTopupAttemptAt: attemptAt, autoTopupLastAttemptAt: attemptAt });
	await seedOrg({ id: 'org-2', plan: 'lifetime', autoTopupLastAttemptAt: iso(Date.now() - HOUR) });
	await seedOrg({ id: 'org-3', autoTopupBundle: null, autoTopupLastAttemptAt: iso(Date.now() - 26 * HOUR) });
	await seedOrg({ id: 'org-4', autoTopupEnabled: 0 });
	addIntent({ id: 'pi_paused', customer: 'cus_org-4', status: 'requires_action', metadata: { type: 'auto_topup', org_id: 'org-4' } });
	await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-4', attemptAt: 'completed:pi_paused', paymentIntentId: 'pi_paused' });
}

test('a database failure at any step is reported once under its phase, without secrets or a second charge', async () => {
	const client = testDb().client;
	const execute = client.execute.bind(client);
	/** Sweeps with the statement at `failAt` refused, and returns what was reported and how far the sweep got. */
	async function sweepFailingAt(failAt: number, secret: string) {
		await reset();
		await seedBusySweep();
		let statements = 0;
		const spy = vi.spyOn(client, 'execute').mockImplementation((async (statement: Parameters<typeof execute>[0]) => {
			if (++statements === failAt) throw new LibsqlError(secret, 'SQLITE_BUSY');
			return execute(statement);
		}) as never);
		const diagnostics = new CronDiagnostics();
		const thrown = await sweepAutoTopUp(5, Date.now() + 20_000, diagnostics).then(() => null, (cause: unknown) => cause);
		spy.mockRestore();
		return { diagnostics, thrown, statements };
	}
	const { statements: steps } = await sweepFailingAt(0, '');
	const phases = new Map<number, string>();
	// The refused statement takes each position in turn, so none is left to chance.
	let turn = 0;
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^test-secret[a-z]{0,8}$/), async (secret) => {
			const failAt = (turn++ % steps) + 1;
			const { diagnostics, thrown } = await sweepFailingAt(failAt, secret);
			const failures = thrown ? [describeCronFailure(thrown, 'auto top-up sweep')] : diagnostics.failures;
			expect(failures).toHaveLength(1);
			expect(failures[0]).toMatchObject({ category: 'database_busy', code: 'SQLITE_BUSY', provider: 'turso' });
			if (!thrown) expect(failures[0]).toMatchObject({ cronRunId: diagnostics.cronRunId });
			phases.set(failAt, failures[0].operation);
			expect(mocks.stripe.paymentIntents.create.mock.calls.length).toBeLessThanOrEqual(1);
			if (!mocks.stripe.paymentIntents.create.mock.calls.length) expect((await orgRow()).autoTopupState).toBe('idle');
			expect(logged()).not.toMatch(SECRETS);
		}),
		{ numRuns: steps * 12 }
	);
	expect(turn).toBeGreaterThanOrEqual(steps);
	const inOrder = [...phases].sort(([a], [b]) => a - b).map(([, phase]) => phase);
	// Once the charge has begun, no failure is blamed on the reconciliation before it.
	expect(inOrder.lastIndexOf('auto_topup.eligible_reconciliation')).toBeLessThan(inOrder.indexOf('auto_topup.precharge_reconciliation'));
	expect([...new Set(inOrder)].sort()).toEqual(
		['charge_preparation', 'eligible_candidates', 'eligible_reconciliation', 'lifetime_candidates', 'lifetime_reconciliation', 'paused_bundles', 'paused_recovery', 'postcharge_check', 'precharge_reconciliation', 'release_claims'].map((phase) => `auto_topup.${phase}`)
	);
}, 120_000);

test('a Stripe failure is reported under its phase with the provider status only', async () => {
	const { paymentIntents } = mocks.stripe;
	const empty = { data: [], has_more: false };
	const stages: { operation: string; arrange: (rejection: Error) => unknown }[] = [
		{ operation: 'lifetime_reconciliation', arrange: (rejection) => paymentIntents.list.mockRejectedValueOnce(rejection) },
		{ operation: 'eligible_reconciliation', arrange: (rejection) => paymentIntents.list.mockResolvedValueOnce(empty).mockRejectedValueOnce(rejection) },
		{ operation: 'precharge_reconciliation', arrange: (rejection) => paymentIntents.list.mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockRejectedValueOnce(rejection) },
		{ operation: 'charge', arrange: (rejection) => (createFailure = rejection) },
		{ operation: 'paused_recovery', arrange: (rejection) => paymentIntents.cancel.mockRejectedValueOnce(rejection) },
		{
			operation: 'paused_recovery',
			arrange: (rejection) => {
				paymentIntents.create.mockImplementationOnce(async (params: { metadata: Record<string, string> }) => {
					await pauseAutoTopupForRefund(testDb().db, 'org-1');
					errors.mockClear();
					return addIntent({ status: 'requires_action', metadata: params.metadata });
				});
				paymentIntents.cancel.mockResolvedValueOnce({ id: 'pi_paused', status: 'canceled' }).mockRejectedValueOnce(rejection);
			}
		}
	];
	// Besides a sweep's stages: the bundle lookup without a key, and a charge made outside any sweep.
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...stages, 'no key' as const, 'outside a sweep' as const), fc.integer({ min: 500, max: 599 }), fc.stringMatching(/^test-secret[a-z]{0,8}$/), async (stage, statusCode, secret) => {
			await reset();
			const rejection = Object.assign(new Error(`${secret} org-1 cus_org-1 https://private-host.invalid`), { type: 'StripeAPIError', statusCode, headers: { authorization: secret } });
			const diagnostics = new CronDiagnostics();
			if (stage === 'no key') {
				await seedOrg({ autoTopupLastAttemptAt: iso(Date.now() - 25 * HOUR) });
				delete mocks.env.STRIPE_SECRET_KEY;
				await sweepAutoTopUp(5, Date.now() + 20_000, diagnostics);
				expect(diagnostics.failures).toMatchObject([{ operation: 'auto_topup.price_lookup', provider: 'stripe' }]);
			} else if (stage === 'outside a sweep') {
				await seedOrg();
				createFailure = rejection;
				expect(await maybeTriggerAutoTopUp('org-1')).toBe(false);
				expect(errors).toHaveBeenCalledWith('auto top-up operation failed:', expect.stringMatching(new RegExp(`httpStatus=${statusCode}.*provider=stripe.*operation=auto_topup\\.charge`)));
				expect(logged()).not.toMatch(/cron failure:|run=/);
			} else {
				await seedBusySweep();
				stage.arrange(rejection);
				await sweepAutoTopUp(5, Date.now() + 20_000, diagnostics);
				expect(diagnostics.failures.map((failure) => failure.operation)).toEqual([`auto_topup.${stage.operation}`]);
				expect(diagnostics.failures[0]).toMatchObject({ sweep: 'autoTopupSweepError', category: 'http', httpStatus: statusCode, provider: 'stripe', cronRunId: diagnostics.cronRunId });
				expect(errors).toHaveBeenCalledWith('cron failure:', JSON.stringify(diagnostics.failures[0]));
				expect(paymentIntents.create.mock.calls.length).toBeLessThanOrEqual(1);
			}
			expect(logged()).not.toMatch(/test-secret|private-host|cus_org|authorization/);
		}),
		{ numRuns: 100 }
	);
}, 120_000);

const raceArb = fc.record({
	resent: fc.boolean(),
	pauseAt: fc.constantFrom('after the claim' as const, 'during the charge' as const, 'after the charge' as const),
	create: fc.constantFrom('succeeds' as const, 'requires action' as const, 'response lost' as const, 'never arrived' as const, 'declines' as const, 'rejected' as const),
	webhook: fc.boolean(),
	refundFails: fc.boolean()
});

test('whenever a refund pause overlaps a charge, the money goes back or never moves, and no credits are granted', async () => {
	await fc.assert(
		fc.asyncProperty(raceArb, async (race) => {
			await reset();
			await seedOrg();
			if (race.resent) {
				createFailure = new Error('timeout');
				await maybeTriggerAutoTopUp('org-1');
				createFailure = undefined;
			}
			const earlierCalls = mocks.stripe.paymentIntents.create.mock.calls.length;
			const pause = () => pauseAutoTopupForRefund(testDb().db, 'org-1');
			const create = mocks.stripe.paymentIntents.create.getMockImplementation()!;
			mocks.stripe.paymentIntents.create.mockImplementationOnce(async (params, options) => {
				if (race.create === 'declines') createFailure = { type: 'StripeCardError', code: 'card_declined' };
				if (race.create === 'rejected') createFailure = { type: 'StripeInvalidRequestError', statusCode: 400 };
				if (race.create === 'never arrived') createFailure = new Error('timeout');
				const intent = createFailure ? null : await create(params, options);
				if (intent && race.create === 'requires action') intent.status = 'requires_action';
				if (race.pauseAt === 'during the charge') await pause();
				if (race.create === 'response lost') throw new Error('response lost');
				if (createFailure) throw createFailure;
				return intent;
			});
			if (race.refundFails) mocks.stripe.refunds.create.mockRejectedValueOnce(new Error('network down'));
			const restore = race.pauseAt === 'after the claim' ? interleave(CLAIM, pause, 'after') : undefined;
			const triggered = await maybeTriggerAutoTopUp('org-1');
			restore?.();
			if (race.pauseAt === 'after the charge') await pause();
			const sent = race.pauseAt !== 'after the claim';
			expect(mocks.stripe.paymentIntents.create).toHaveBeenCalledTimes(earlierCalls + (sent ? 1 : 0));
			if (race.pauseAt === 'during the charge') expect(triggered).toBe(false);

			if (race.webhook) {
				for (const intent of intents.filter((candidate) => candidate.status === 'succeeded')) {
					await grantAutoTopupCredits('org-1', intent).catch((cause: Error) => expect(cause.message).toBe('network down'));
				}
			}
			for (let tick = 0; tick < 3; tick++) await sweepPausedTopups(10);

			expect(await getCredits('org-1')).toBe(0);
			expect(await orgRow()).toMatchObject({ autoTopupEnabled: 0, autoTopupState: 'disabled', autoTopupPauseReason: 'refund' });
			for (const intent of intents) {
				expect([intent.status, intent.refunded]).toEqual(intent.status === 'succeeded' ? ['succeeded', intent.amount] : ['canceled', 0]);
			}
			const unresolved = (await recoveries()).filter((row) => row.resolvedAt === null);
			// Only a payment Stripe may still be holding, and cannot yet show, stays open.
			const unknowable = intents.length === 0 && (sent ? race.create === 'never arrived' || race.pauseAt === 'during the charge' : race.resent);
			expect(unresolved).toHaveLength(unknowable ? 1 : 0);
			for (const [params, options] of mocks.stripe.refunds.create.mock.calls) {
				expect(options.idempotencyKey).toBe(`refund:autotopup-paused:${params.payment_intent}`);
			}
		}),
		{ numRuns: 200 }
	);
});

const outcomeArb = fc.record({
	status: usually(fc.constant('succeeded'), fc.constantFrom('canceled', 'requires_payment_method', 'requires_capture', 'requires_confirmation', 'requires_action', 'processing', 'surprise', undefined)),
	cancel: fc.constantFrom('canceled', 'canceled', 'another payment', 'not canceled', 'fails'),
	charge: usually(fc.constantFrom('named', 'expanded'), fc.constantFrom('another intent', 'another intent expanded', 'no intent', 'no id', 'no amount', 'refunded too much', 'negative refund', 'two charges', 'no charge')),
	refundedCents: fc.constantFrom(0, 50, 100),
	// Refunds Stripe already holds for a fully refunded charge.
	existing: fc.array(fc.record({ status: fc.constantFrom('succeeded', 'succeeded', 'pending', 'requires_action', 'failed', 'canceled', 'odd'), amount: fc.constantFrom(50, 100), id: usually(fc.constant('re_old'), fc.constantFrom('', ' ')) }), { maxLength: 2 }),
	morePages: usually(fc.constant(false), fc.constant(true)),
	newRefund: fc.constantFrom('succeeded', 'succeeded', 'pending', 'requires_action', 'failed', 'canceled'),
	granted: fc.boolean(),
	debitFails: fc.boolean()
});

test('a recovery resolves only on Stripe’s confirmation, reverses any granted credits once, and stays retryable otherwise', async () => {
	await fc.assert(
		fc.asyncProperty(outcomeArb, async (setup) => {
			await reset();
			await seedOrg({ creditsRemaining: setup.granted ? 100 : 0 });
			if (setup.granted) await grantRow('pi_1');
			await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt: 'completed:pi_1', paymentIntentId: 'pi_1' });
			const [row] = await recoveries();
			const pi = addIntent({ id: 'pi_1', amount: 100, status: setup.status, metadata: metadataFor(), refunded: setup.refundedCents });
			const { paymentIntents, charges, refunds } = mocks.stripe;
			const cancelFailure = Object.assign(new Error('test-secret https://private-host.invalid'), { type: 'StripeAPIError', statusCode: 500 });
			if (setup.cancel === 'fails') paymentIntents.cancel.mockRejectedValue(cancelFailure);
			else paymentIntents.cancel.mockResolvedValue({ id: setup.cancel === 'another payment' ? 'pi_2' : 'pi_1', status: setup.cancel === 'not canceled' ? 'processing' : 'canceled' });
			charges.list.mockImplementation(async () => {
				const charge: Record<string, unknown> = chargeOf(intentById('pi_1'));
				charge.id = 'ch_pi_1';
				if (setup.charge === 'expanded') charge.payment_intent = { id: 'pi_1' };
				if (setup.charge === 'another intent') charge.payment_intent = 'pi_2';
				if (setup.charge === 'another intent expanded') charge.payment_intent = { id: 'pi_2' };
				if (setup.charge === 'no intent') delete charge.payment_intent;
				if (setup.charge === 'no id') charge.id = '';
				if (setup.charge === 'no amount') charge.amount = 0;
				if (setup.charge === 'refunded too much') charge.amount_refunded = 101;
				if (setup.charge === 'negative refund') charge.amount_refunded = -1;
				return { data: setup.charge === 'no charge' ? [] : setup.charge === 'two charges' ? [charge, charge] : [charge] };
			});
			refunds.list.mockImplementation(async () => (intentById('pi_1').refunded === 100 && setup.refundedCents !== 100 ? { data: [{ id: 're_new', amount: 100, status: 'succeeded' }], has_more: false } : { data: setup.existing, has_more: setup.morePages }));
			refunds.create.mockImplementation(async () => {
				if (setup.newRefund === 'succeeded') intentById('pi_1').refunded = 100;
				return { id: 're_new', status: setup.newRefund };
			});
			if (setup.debitFails) await testDb().client.execute("CREATE TRIGGER fail_debit BEFORE UPDATE OF credits_remaining ON organizations BEGIN SELECT RAISE(ABORT, 'debit unavailable'); END");

			const badCharge = !['named', 'expanded'].includes(setup.charge);
			const confirmable = !setup.morePages && setup.existing.every((refund) => refund.id.trim() && refund.status !== 'odd');
			const sum = (...statuses: string[]) => setup.existing.filter((refund) => statuses.includes(refund.status)).reduce((total, refund) => total + refund.amount, 0);
			let expected: boolean | 'error';
			if (setup.status === 'canceled') expected = true;
			else if (setup.status === 'surprise' || setup.status === undefined) expected = 'error';
			else if (setup.status !== 'succeeded') expected = setup.cancel === 'canceled' ? true : 'error';
			else if (badCharge) expected = 'error';
			else if (setup.refundedCents === 100) expected = confirmable && sum('succeeded', 'pending', 'requires_action') === 100 ? sum('succeeded') === 100 : 'error';
			else expected = setup.newRefund === 'succeeded' ? true : setup.newRefund === 'pending' || setup.newRefund === 'requires_action' ? false : 'error';
			const debits = setup.granted && setup.status === 'succeeded' && expected === true;
			const debitBlocked = debits && setup.debitFails;

			let result: boolean | 'error';
			let failure = '';
			try {
				result = await recoverPausedTopup(row, pi).catch((cause: Error) => {
					failure = cause.message;
					return 'error' as const;
				});
			} finally {
				if (setup.debitFails) await testDb().client.execute('DROP TRIGGER fail_debit');
			}
			expect(result).toBe(debitBlocked ? 'error' : expected);
			const [after] = await recoveries();
			expect([after.resolvedAt !== null, after.lastError]).toEqual([result === true, result === 'error' ? 'refund_or_cancellation_failed' : null]);
			expect(await getCredits('org-1')).toBe(!setup.granted || (debits && !debitBlocked) ? 0 : 100);
			// Reversing our own refund never switches auto top-up off.
			expect((await orgRow()).autoTopupEnabled).toBe(1);
			// The reversal is anchored as the charge's refund, so the refund webhook cannot take it twice.
			const reversals = (await testDb().db.select().from(creditTransactions)).filter((entry) => entry.delta < 0);
			expect(reversals.map(({ reason, refType, refId }) => [reason, refType, refId])).toEqual(debits && !debitBlocked ? [['refund', 'refund', 'ch_pi_1']] : []);
			if (setup.status !== 'succeeded' && setup.status !== 'canceled' && expected !== 'error') expect(paymentIntents.cancel).toHaveBeenCalledWith('pi_1', { cancellation_reason: 'requested_by_customer' });
			if (setup.status === 'succeeded' && badCharge) expect(failure).toContain('invalid charge');
			if (setup.cancel === 'not canceled' && result === 'error' && setup.status !== 'succeeded' && setup.status !== 'surprise' && setup.status !== undefined) expect(failure).toContain('cancellation did not complete');
			if (setup.status === 'succeeded' && (badCharge || setup.refundedCents === 100)) expect(refunds.create).not.toHaveBeenCalled();
			if (badCharge && setup.status === 'succeeded') expect(refunds.list).not.toHaveBeenCalled();
			if (result === 'error') {
				expect(logged()).toContain('manual refund required');
				expect(logged()).toContain('"operation":"auto_topup.paused_recovery"');
			}
			if (setup.cancel === 'fails' && result === 'error' && setup.status !== 'succeeded') expect(logged()).not.toMatch(/test-secret|private-host|pi_1|org-1/);

			if (result === true) {
				const calls = () => [paymentIntents.cancel, charges.list, refunds.create].map((fn) => fn.mock.calls.length);
				const before = calls();
				expect(await recoverPausedTopup(row, pi)).toBe(true);
				expect(calls()).toEqual(before);
			} else if (result === false && setup.refundedCents !== 100) {
				refunds.retrieve.mockResolvedValue({ id: 're_new', status: 'succeeded' });
				expect(await recoverPausedTopup((await recoveries())[0], pi)).toBe(true);
				expect(refunds.retrieve.mock.calls[0][0]).toBe('re_new');
				expect(refunds.create).toHaveBeenCalledTimes(1);
			} else if (debitBlocked && setup.refundedCents !== 100) {
				expect(await recoverPausedTopup((await recoveries())[0], pi)).toBe(true);
				expect(await getCredits('org-1')).toBe(0);
				expect(refunds.create).toHaveBeenCalledTimes(1);
			}
		}),
		{ numRuns: 400 }
	);
});

// Seconds before now, coarse enough that two instants often coincide.
const secondsAgo = fc.integer({ min: 1, max: 20 }).map((n) => -n * 10);
const boundaryArb = fc.record({
	payments: fc.array(fc.record({ created: secondsAgo, webhookLag: fc.constantFrom(0, 30) }), { minLength: 1, maxLength: 3 }),
	refunds: fc.array(secondsAgo, { minLength: 1, maxLength: 3 }),
	consent: fc.option(secondsAgo),
	consentGivenLater: fc.boolean()
});

test('a refund takes back exactly the top-ups charged at or after it that no later consent covers', async () => {
	await fc.assert(
		fc.asyncProperty(boundaryArb, async (setup) => {
			await reset();
			const now = nowSeconds();
			const at = (offset: number) => iso((now + offset) * 1000);
			const consent = setup.consent === null ? null : at(setup.consent);
			await seedOrg({ creditsRemaining: 100 * setup.payments.length, autoTopupConsentedAt: setup.consentGivenLater ? null : consent });
			for (const [i, payment] of setup.payments.entries()) {
				addIntent({ id: `pi_${i}`, amount: 100, created: now + payment.created, metadata: metadataFor() });
				await grantRow(`pi_${i}`, at(Math.min(0, payment.created + payment.webhookLag)));
			}
			for (const refund of setup.refunds) await pauseAutoTopupForRefund(testDb().db, 'org-1', at(refund));
			if (setup.consentGivenLater) await testDb().db.update(organizations).set({ autoTopupConsentedAt: consent });
			await sweepPausedTopups(10);

			const earliest = Math.min(...setup.refunds);
			const takenBack = setup.payments
				.map((payment, i) => ({ ...payment, id: `pi_${i}` }))
				.filter((payment) => Math.min(0, payment.created + payment.webhookLag) >= earliest)
				.filter((payment) => !(payment.created < earliest || (setup.consent !== null && setup.consent > earliest && payment.created >= setup.consent)));
			expect(refundedIds()).toEqual(takenBack.map((payment) => payment.id));
			expect(await getCredits('org-1')).toBe(100 * (setup.payments.length - takenBack.length));
			expect((await recoveries()).filter((row) => row.resolvedAt === null)).toEqual([]);
			const paused = setup.consentGivenLater || setup.consent === null || setup.refunds.some((refund) => refund >= setup.consent!);
			expect((await orgRow()).autoTopupEnabled).toBe(paused ? 0 : 1);
		}),
		{ numRuns: 200 }
	);
});

test('an earlier refund arriving during the lookup, or a charge time Stripe cannot mean, keeps the recovery open', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 100, max: 1000 }), fc.integer({ min: 1, max: 50 }), fc.constantFrom(Number.MAX_SAFE_INTEGER, 'future' as const, 0, -1, 1.5), async (age, gap, badTime) => {
			await reset();
			const now = nowSeconds();
			const at = (offset: number) => iso((now + offset) * 1000);
			await seedOrg({ creditsRemaining: 100 });
			const intent = addIntent({ id: 'pi_0', amount: 100, created: now - age, metadata: metadataFor() });
			await grantRow('pi_0', at(0));
			await pauseAutoTopupForRefund(testDb().db, 'org-1', at(-age + gap));
			const charges = mocks.stripe.charges.list.getMockImplementation()!;
			mocks.stripe.charges.list.mockImplementationOnce(async (query) => {
				await pauseAutoTopupForRefund(testDb().db, 'org-1', at(-age - gap));
				return charges(query);
			});
			await sweepPausedTopups(1);
			expect((await recoveries())[0].resolvedAt).toBeNull();
			expect(refundedIds()).toEqual([]);

			intent.created = badTime === 'future' ? now + 86_400 : badTime;
			await sweepPausedTopups(1);
			expect((await recoveries())[0]).toMatchObject({ resolvedAt: null, lastError: 'refund_or_cancellation_failed' });
			expect(refundedIds()).toEqual([]);
			expect(await getCredits('org-1')).toBe(100);

			// A clock a minute ahead is ordinary skew, not a bad record.
			intent.created = now - age;
			await sweepPausedTopups(1);
			expect(refundedIds()).toEqual(['pi_0']);
			expect(await getCredits('org-1')).toBe(0);
		}),
		{ numRuns: 100 }
	);
});

test('a refund seen before its own top-up is granted spares that top-up and takes back the replacements', async () => {
	await fc.assert(
		fc.asyncProperty(fc.nat(2), async (replacements) => {
			await reset();
			const attemptAt = iso(Date.now());
			await seedOrg({ creditsRemaining: 50, autoTopupState: 'in_flight', autoTopupAttemptAt: attemptAt, autoTopupLastAttemptAt: attemptAt, autoTopupSubmittedAt: attemptAt });
			for (let i = 0; i < replacements; i++) await grantRow(`pi_replacement_${i}`);
			await testDb().db.insert(stripeRefundObservations).values({ chargeId: 'ch_own', refundedAmountCents: 100, occurredAt: iso(Date.now() - 60_000) });
			const own = addIntent({ id: 'pi_own', metadata: metadataFor(attemptAt) });
			expect(await grantAutoTopupCredits('org-1', { ...own, latest_charge: 'ch_own' })).toBe(true);
			expect(await getCredits('org-1')).toBe(550);
			expect((await recoveries()).map((row) => row.paymentIntentId)).toEqual(Array.from({ length: replacements }, (_, i) => `pi_replacement_${i}`));
			expect(await orgRow()).toMatchObject({ autoTopupEnabled: 0, autoTopupState: 'disabled' });
		}),
		{ numRuns: 100 }
	);
});

const NOISE = ['another attempt', 'another org', 'not a top-up', 'legacy later that day', 'bad date', 'bad status', 'no correlation'] as const;
const lookupArb = fc.record({
	targets: fc.array(fc.constantFrom('exact' as const, 'legacy' as const), { maxLength: 2 }),
	noise: fc.array(fc.constantFrom(...NOISE), { maxLength: 4 }),
	order: fc.infiniteStream(fc.nat()),
	pageSize: fc.integer({ min: 1, max: 4 }),
	orgErased: fc.boolean(),
	swapsOnRetrieve: usually(fc.constant(false), fc.constant(true))
});

test('the paused payment is found across pages, and nothing else is ever refunded', async () => {
	await fc.assert(
		fc.asyncProperty(lookupArb, async (setup) => {
			await reset();
			const attempt = Math.floor(Date.now() / 1000) * 1000 - 3 * HOUR;
			const attemptAt = iso(attempt);
			const day = attemptAt.slice(0, 10);
			await seedOrg({ creditsRemaining: 0 });
			await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt, customerId: 'cus_org-1' });
			if (setup.orgErased) await testDb().db.delete(organizations);
			const base = { type: 'auto_topup', org_id: 'org-1' };
			const items = [...setup.targets, ...setup.noise].map((kind) => ({ kind, rank: setup.order.next().value! })).sort((a, b) => a.rank - b.rank);
			for (const [i, { kind }] of items.entries()) {
				const variants: Record<typeof kind, Record<string, string>> = {
					exact: { ...base, auto_topup_attempt_at: attemptAt },
					legacy: { ...base, auto_topup_attempt_day: day },
					'another attempt': { ...base, auto_topup_attempt_at: iso(attempt - HOUR) },
					'another org': { ...base, org_id: 'org-2', auto_topup_attempt_at: attemptAt },
					'not a top-up': { org_id: 'org-1', auto_topup_attempt_at: attemptAt },
					'legacy later that day': { ...base, auto_topup_attempt_day: iso(attempt + 2 * HOUR).slice(0, 10) },
					'bad date': { ...base, auto_topup_attempt_day: '2026-99-99' },
					'bad status': { ...base, auto_topup_attempt_at: attemptAt },
					'no correlation': base
				};
				const metadata = variants[kind];
				addIntent({
					id: `pi_${i}`,
					status: kind === 'bad status' ? 'odd' : 'succeeded',
					created: kind === 'no correlation' ? Number.MAX_SAFE_INTEGER : attempt / 1000 + (kind === 'legacy' ? 30 : kind === 'legacy later that day' ? 7200 : 0),
					metadata
				});
			}
			pageSize = setup.pageSize;
			if (setup.swapsOnRetrieve) mocks.stripe.paymentIntents.retrieve.mockImplementation(async (id: string) => ({ ...intentById(id), id: 'pi_swapped' }));
			const pages = Math.max(1, Math.ceil(items.length / setup.pageSize));
			const targets = items.flatMap(({ kind }, i) => (kind === 'exact' || kind === 'legacy' ? [`pi_${i}`] : []));
			const list = mocks.stripe.paymentIntents.list;

			for (let tick = 0; tick < pages; tick++) {
				expect(refundedIds()).toEqual([]);
				await sweepPausedTopups(1);
				// One persisted page per tick, resuming where the last one ended.
				expect(list.mock.calls.length).toBeLessThanOrEqual(tick + 1);
				if (list.mock.calls.length === tick + 1) {
					expect(list.mock.calls[tick][0]).toEqual({ customer: 'cus_org-1', created: { gte: Math.floor((attempt - 60_000) / 1000) }, limit: 100, ...(tick ? { starting_after: `pi_${tick * setup.pageSize - 1}` } : {}) });
				}
			}
			const [row] = await recoveries();
			if (targets.length === 2) {
				expect(row).toMatchObject({ lastError: 'ambiguous_payment', resolvedAt: null });
				expect(refundedIds()).toEqual([]);
				expect(await sweepPausedTopups(1)).toBe(0);
			} else {
				const onLastPage = targets.length === 1 && Number(targets[0].slice(3)) >= (pages - 1) * setup.pageSize;
				if (targets.length === 1 && (onLastPage || !setup.swapsOnRetrieve)) {
					expect(refundedIds()).toEqual(targets);
					expect(row).toMatchObject({ paymentIntentId: targets[0], lastError: null, resolvedAt: expect.any(String) });
				} else {
					expect(refundedIds()).toEqual([]);
					expect(row).toMatchObject({ paymentIntentId: null, resolvedAt: null, lastError: 'refund_or_cancellation_failed' });
					if (targets.length === 0) {
						// Nothing yet: the next tick starts over from the first page.
						expect(row).toMatchObject({ paymentLookupCursor: null, lookupCandidateId: null });
						await sweepPausedTopups(1);
						expect(list.mock.calls.at(-1)![0]).not.toHaveProperty('starting_after');
					}
				}
			}
		}),
		{ numRuns: 200 }
	);
});

test('a recovery never acts on a payment it cannot tie to its attempt', async () => {
	const suffix = fc.stringMatching(/^[a-z0-9]{1,8}$/);
	// Metadata that names another organization, another kind of payment, or both.
	const foreign = fc.oneof(
		suffix.map((other) => ({ type: 'auto_topup', org_id: `org-x${other}` })),
		suffix.map((other) => ({ type: `checkout_${other}`, org_id: 'org-1' }))
	);
	await fc.assert(
		fc.asyncProperty(foreign, suffix, suffix, async (metadata, blind, linked) => {
			await reset();
			await seedOrg();
			await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt: iso(Date.now()), customerId: 'cus_org-1' });
			const [row] = await recoveries();
			const pi = addIntent({ id: 'pi_1', status: 'requires_action', metadata: metadataFor() });

			await expect(recoverPausedTopup(row, { ...pi, metadata })).rejects.toThrow('invalid organization metadata');
			// A payment with no creation time or attempt identity cannot be cleared for a grant.
			await expect(grantAutoTopupCredits('org-1', { id: `pi_blind_${blind}`, status: 'succeeded', metadata: metadataFor() })).rejects.toThrow('cannot be correlated');
			expect(await getCredits('org-1')).toBe(0);

			await testDb().db.update(stripeAutoTopupRecoveries).set({ paymentIntentId: `pi_other_${linked}` });
			await expect(recoverPausedTopup(row, pi)).rejects.toThrow('different payment intent');
			expect(mocks.stripe.paymentIntents.cancel).not.toHaveBeenCalled();

			// A losing worker does not overwrite the winner's success.
			await testDb().db.update(stripeAutoTopupRecoveries).set({ paymentIntentId: null });
			mocks.stripe.paymentIntents.cancel.mockImplementationOnce(async () => {
				await testDb().db.update(stripeAutoTopupRecoveries).set({ resolvedAt: iso(Date.now()) });
				throw new Error('another worker already canceled it');
			});
			expect(await recoverPausedTopup(row, pi)).toBe(true);
			expect((await recoveries())[0]).toMatchObject({ lastError: null, resolvedAt: expect.any(String) });
		}),
		{ numRuns: 100 }
	);
});

test('a page that cannot advance, or ambiguity found by another worker, stops the lookup', async () => {
	const other = (id: string) => ({ id, status: 'succeeded', metadata: {} });
	await fc.assert(
		fc.asyncProperty(fc.constantFrom([], [other('')]), fc.stringMatching(/^pi_[a-z0-9]{1,12}$/), async (stuck, id) => {
			await reset();
			await seedOrg();
			await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt: iso(Date.now()), customerId: 'cus_org-1' });
			mocks.stripe.paymentIntents.list.mockResolvedValueOnce({ data: stuck, has_more: true });
			await sweepPausedTopups(1);
			expect((await recoveries())[0]).toMatchObject({ paymentLookupCursor: null, lastError: 'refund_or_cancellation_failed' });
			mocks.stripe.paymentIntents.list.mockResolvedValueOnce({ data: [other(id)], has_more: true });
			const restore = interleave(/^update "stripe_auto_topup_recoveries" set "payment_lookup_cursor"/i, () => testDb().db.update(stripeAutoTopupRecoveries).set({ lastError: 'ambiguous_payment' }));
			await sweepPausedTopups(1);
			restore();
			expect((await recoveries())[0]).toMatchObject({ lastError: 'ambiguous_payment', paymentLookupCursor: null });
		}),
		{ numRuns: 100 }
	);
});

test('recovery takes at most half of a sweep’s slots and never spends one on an ambiguous row', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.nat(4), fc.nat(2), fc.nat(5), async (limit, pending, ambiguous, due) => {
			await reset();
			await seedOrg({ id: 'org-paused', autoTopupEnabled: 0 });
			for (let i = 0; i < pending + ambiguous; i++) {
				const id = `pi_paused_${i}`;
				addIntent({ id, customer: 'cus_org-paused', status: 'canceled', metadata: { type: 'auto_topup', org_id: 'org-paused' } });
				await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-paused', attemptAt: `completed:${id}`, paymentIntentId: id, lastError: i < pending ? null : 'ambiguous_payment' });
			}
			for (let i = 1; i <= due; i++) await seedOrg({ id: `org-${i}` });
			const triggered = await sweepAutoTopUp(limit);
			const attempted = Math.min(pending, limit > 1 ? Math.floor(limit / 2) : limit);
			expect(mocks.stripe.paymentIntents.retrieve).toHaveBeenCalledTimes(attempted);
			expect(triggered).toBe(Math.min(due, limit - attempted));
			expect((await recoveries()).filter((row) => row.lastError === 'ambiguous_payment' && row.lastCheckedAt === null)).toHaveLength(ambiguous);
		})
	);
});

test('every recovery request gets only the time left, without retries, and none is sent after the deadline', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.integer({ min: -100, max: 500 })), fc.boolean(), fc.boolean(), async (budget, bound, refunded) => {
			await reset();
			const start = Date.now();
			freezeAt(start);
			await seedOrg();
			const intent = addIntent({ id: 'pi_1', refunded: refunded ? 2040 : 0, metadata: metadataFor(iso(start)) });
			await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt: iso(start), customerId: 'cus_org-1', paymentIntentId: bound ? intent.id : null });
			const { paymentIntents, charges, refunds } = mocks.stripe;
			const options: [number, unknown][] = [];
			for (const fn of [paymentIntents.retrieve, paymentIntents.list, charges.list, refunds.list, refunds.create]) {
				const answer = fn.getMockImplementation()!;
				fn.mockImplementation(async (...args: unknown[]) => {
					if (budget === null) expect(args.slice(1).filter((arg) => typeof arg === 'string' || Object.hasOwn(Object(arg), 'timeout'))).toEqual([]);
					options.push([Date.now() - start, args.at(-1)]);
					vi.setSystemTime(Date.now() + 100);
					return answer(...args);
				});
			}
			if (budget === null) {
				expect(await sweepPausedTopups(1)).toBe(1);
				expect((await recoveries())[0].resolvedAt).not.toBeNull();
			} else {
				if (budget <= 0 && bound) await expect(recoverPausedTopup((await recoveries())[0], intent, start + budget)).rejects.toThrow('shared deadline expired');
				const attempted = await sweepPausedTopups(1, start + budget);
				expect(attempted).toBe(budget > 0 ? 1 : 0);
				// Lookup, charge, then either a new refund or the existing ones.
				expect(options).toHaveLength(Math.max(0, Math.min(3, Math.ceil(budget / 100))));
				for (const [elapsed, sent] of options) expect(sent).toMatchObject({ timeout: budget - elapsed, maxNetworkRetries: 0 });
				expect((await recoveries())[0].resolvedAt !== null).toBe(budget > 200);
			}
		})
	);
});

test('a row skipped by the deadline costs no slot, and a failed one is reported and counted', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 100 * HOUR }), fc.stringMatching(/^test-secret[a-z]{0,8}$/), async (overdue, secret) => {
			await reset();
			await seedOrg();
			await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt: iso(Date.now()), customerId: 'cus_org-1' });
			const diagnostics = new CronDiagnostics();
			expect(await sweepPausedTopups(1, Date.now() - overdue, diagnostics)).toBe(0);
			mocks.stripe.paymentIntents.list.mockRejectedValueOnce(new Error(secret));
			expect(await sweepPausedTopups(1, undefined, diagnostics)).toBe(1);
			expect(diagnostics.failures).toMatchObject([{ operation: 'auto_topup.paused_recovery', cronRunId: diagnostics.cronRunId }]);
			expect(logged()).not.toMatch(SECRETS);
		}),
		{ numRuns: 100 }
	);
});

test('a payment charged before a refund keeps its credits and one charged after goes back, whether the webhook or the sweep comes first', async () => {
	await fc.assert(
		fc.asyncProperty(secondsAgo, secondsAgo, fc.boolean(), async (charged, refunded, webhookFirst) => {
			await reset();
			const now = nowSeconds();
			const attemptAt = iso((now - 300) * 1000);
			await seedOrg({ creditsRemaining: 0, autoTopupState: 'in_flight', autoTopupAttemptAt: attemptAt, autoTopupLastAttemptAt: attemptAt, autoTopupSubmittedAt: attemptAt });
			const payment = addIntent({ id: 'pi_1', created: now + charged, metadata: metadataFor(attemptAt) });
			await pauseAutoTopupForRefund(testDb().db, 'org-1', iso((now + refunded) * 1000));
			const webhook = () => grantAutoTopupCredits('org-1', { ...payment, latest_charge: 'ch_pi_1' });
			const kept = charged < refunded;

			if (!webhookFirst) await sweepPausedTopups(10);
			expect(await webhook()).toBe(kept);
			await sweepPausedTopups(10);

			expect(await getCredits('org-1')).toBe(kept ? 500 : 0);
			expect(refundedIds()).toEqual(kept ? [] : ['pi_1']);
			expect((await recoveries()).map((row) => [row.resolvedAt !== null, row.lastError])).toEqual([[true, kept ? 'payment_precedes_refund' : null]]);
		}),
		{ numRuns: 100 }
	);
});

test('malformed listed payments are skipped and counted, and the paused one is still recovered', async () => {
	const attemptAt = iso(Date.now() - HOUR);
	const metadata = { type: 'auto_topup', org_id: 'org-1', auto_topup_attempt_at: attemptAt };
	const malformed = fc.constantFrom(null, {}, { id: '', status: 'succeeded', metadata }, { id: 7, status: 'succeeded', metadata }, { id: 'pi_odd', status: 'odd', metadata }, { id: 'pi_blank', metadata }, { id: 'pi_loose', status: 'succeeded', metadata: { type: 'auto_topup', org_id: 'org-1' } });
	await fc.assert(
		fc.asyncProperty(fc.array(malformed, { maxLength: 4 }), fc.nat(4), async (noise, at) => {
			await reset();
			await seedOrg();
			await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt, customerId: 'cus_org-1' });
			const target = addIntent({ id: 'pi_1', metadata });
			const data: unknown[] = [...noise];
			data.splice(at % (noise.length + 1), 0, target);
			mocks.stripe.paymentIntents.list.mockResolvedValueOnce({ data, has_more: false });

			await sweepPausedTopups(1);

			expect(refundedIds()).toEqual(['pi_1']);
			if (noise.length) expect(errors).toHaveBeenCalledWith('auto top-up recovery skipped malformed payment items', { skipped: noise.length });
			else expect(logged()).not.toContain('skipped malformed');
		})
	);
});
