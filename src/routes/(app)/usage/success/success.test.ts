import { createHash } from 'node:crypto';

import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { creditTransactions, organizations, stripeCheckoutAttempts, stripeEvents, stripeLifetimeEntitlements, stripeLifetimeSlots } from '$lib/server/db/schema';
import '$lib/server/testarbitraries';
import { applyLedgerDelta, getCredits } from '$lib/server/billing/ledger';
import { bundleById } from '$lib/server/stripe/bundles';
import { handleStripeEvent } from '$lib/server/stripe/webhooks';

const mocks = vi.hoisted(() => ({
	sessionsRetrieve: vi.fn(),
	refundsCreate: vi.fn()
}));

vi.mock('$lib/server/stripe/client', () => ({
	getStripe: () => ({
		checkout: { sessions: { retrieve: mocks.sessionsRetrieve } },
		refunds: { create: mocks.refundsCreate }
	})
}));
vi.mock('$env/dynamic/private', () => ({ env: { MODERATY_DEPLOYMENT: 'self-hosted', UNLIMITED_ACCESS_EMAILS: '' } }));

import { render } from 'svelte/server';

import Page from './+page.svelte';
import { load } from './+page.server';

const TABLES = ['organizations', 'credit_transactions', 'stripe_events', 'stripe_checkout_attempts', 'stripe_lifetime_slots', 'stripe_lifetime_entitlements', 'stripe_pending_reversals'];

setupTestDb(TABLES);
afterEach(() => vi.restoreAllMocks());

const OUTCOMES = ['granted', 'pending', 'failed', 'refunded', 'manualRefund'] as const;
type Outcome = (typeof OUTCOMES)[number];

const logged: string[] = [];

async function fresh(plan: 'free' | 'lifetime' = 'free'): Promise<void> {
	vi.restoreAllMocks();
	await wipeTables(TABLES);
	logged.length = 0;
	vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void logged.push(args.join(' ')));
	vi.spyOn(console, 'info').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	mocks.sessionsRetrieve.mockReset();
	mocks.refundsCreate.mockReset().mockResolvedValue({ id: 're_1', status: 'succeeded' });
	await testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', plan });
}

async function loadPage(sessionId: string | null) {
	const url = new URL('/usage/success', 'http://localhost');
	if (sessionId !== null) url.searchParams.set('session_id', sessionId);
	return (await load({ locals: { user: TEST_OWNER }, url } as never)) as Exclude<Awaited<ReturnType<typeof load>>, void>;
}

/** The one outcome the page claims; fails if it claims none or several. */
function outcomeOf(data: Record<Outcome, boolean>): Outcome {
	for (const o of OUTCOMES) expect(typeof data[o]).toBe('boolean');
	const claimed = OUTCOMES.filter((o) => data[o]);
	expect(claimed).toHaveLength(1);
	return claimed[0];
}

const sessionIdArb = fc.stringMatching(/^cs_[a-z0-9]{16}$/);
const attemptArb = fc.constantFrom(null, 'open', 'manual_refund_required');

async function seedAttempt(sessionId: string, status: string | null): Promise<void> {
	if (status) await testDb().db.insert(stripeCheckoutAttempts).values({ attemptId: 'att', orgId: 'org-1', product: 'test', idempotencyKey: 'k', stripeSessionId: sessionId, status });
}

const attemptStatus = async () => (await testDb().db.select().from(stripeCheckoutAttempts).get())?.status ?? null;

const chargeArb = fc.constantFrom('clean', 'refunded', 'disputed');
const chargeFor = (state: string) => ({ id: 'ch_1', amount: 100, amount_refunded: state === 'refunded' ? 100 : 0, refunded: state === 'refunded', disputed: state === 'disputed' });

test('a test checkout is only observed: it passes when the webhook both delivered and granted, and the money is still there', async () => {
	await fc.assert(
		fc.asyncProperty(
			sessionIdArb,
			fc.constantFrom('paid', 'paid', 'paid', 'unpaid', 'no_payment_required'),
			chargeArb,
			fc.boolean(),
			fc.constantFrom(null, 'unprocessed', 'processed', 'otherEvent'),
			fc.constantFrom('checkout.session.completed', 'checkout.session.async_payment_succeeded'),
			attemptArb,
			async (sessionId, paymentStatus, charge, granted, event, eventType, attempt) => {
				await fresh();
				await seedAttempt(sessionId, attempt);
				if (granted) await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: 1, reason: 'purchase', refType: 'checkout_session', refId: sessionId });
				if (event) {
					await testDb().db.insert(stripeEvents).values({
						eventId: 'evt_1', objectId: sessionId, objectType: 'checkout.session',
						eventType: event === 'otherEvent' ? 'checkout.session.expired' : eventType,
						processedAt: event === 'unprocessed' ? null : '2026-01-01T00:00:00.000Z'
					});
				}
				mocks.sessionsRetrieve.mockResolvedValue({ id: sessionId, payment_status: paymentStatus, metadata: { org_id: 'org-1', product: 'test' }, payment_intent: { id: 'pi_1', latest_charge: chargeFor(charge) } });

				const data = await loadPage(sessionId);

				const delivered = event === 'processed';
				const expected: Outcome =
					paymentStatus === 'unpaid' ? 'pending'
					: paymentStatus === 'no_payment_required' ? 'failed'
					: charge === 'disputed' ? 'failed'
					: delivered && charge === 'refunded' ? 'refunded'
					: delivered && granted ? 'granted'
					: attempt === 'manual_refund_required' ? 'manualRefund'
					: 'pending';
				expect(data.test).toBe(true);
				expect(outcomeOf(data)).toBe(expected);
				// Looking at the page grants nothing and resolves nothing.
				expect(await getCredits('org-1')).toBe(granted ? 1 : 0);
				expect(await attemptStatus()).toBe(attempt);
			}
		),
		{ numRuns: 150 }
	);
});

const purchaseArb = fc.oneof(
	fc.record({ kind: fc.constant('bundle' as const), bundle: fc.constantFrom('credits_100', 'credits_500', 'credits_2000') }),
	fc.record({ kind: fc.constant('badBundle' as const), bundle: fc.stringMatching(/^credits_9[0-9]{3}$/) }),
	fc.record({ kind: fc.constant('lifetime' as const), owned: fc.boolean(), refund: fc.constantFrom('succeeded', 'failed') })
);

test('a paid purchase is fulfilled once however often the page loads, and never reported granted when it was not', async () => {
	await fc.assert(
		fc.asyncProperty(sessionIdArb, purchaseArb, fc.constantFrom('paid', 'paid', 'unpaid'), fc.integer({ min: 2, max: 3 }), async (sessionId, purchase, paymentStatus, loads) => {
			const owned = purchase.kind === 'lifetime' && purchase.owned;
			await fresh(owned ? 'lifetime' : 'free');
			if (owned) {
				await testDb().db.insert(stripeLifetimeEntitlements).values({ id: 1, orgId: 'org-1', slot: 1, checkoutSessionId: 'cs_first' });
				await testDb().db.update(stripeLifetimeSlots).set({ activeOrgId: 'org-1', activeEntitlementId: 1 }).where(eq(stripeLifetimeSlots.slot, 1));
			}
			await seedAttempt(sessionId, 'open');
			if (purchase.kind === 'lifetime') mocks.refundsCreate.mockResolvedValue({ id: 're_1', status: purchase.refund });
			mocks.sessionsRetrieve.mockResolvedValue({
				id: sessionId,
				mode: 'payment',
				payment_status: paymentStatus,
				metadata: { org_id: 'org-1', ...(purchase.kind === 'lifetime' ? { product: 'lifetime' } : { bundle: purchase.bundle }) },
				payment_intent: { id: 'pi_1', latest_charge: 'ch_1' }
			});
			const expected: Outcome =
				paymentStatus === 'unpaid' ? 'pending'
				: purchase.kind === 'badBundle' ? 'failed'
				: owned ? (purchase.kind === 'lifetime' && purchase.refund === 'failed' ? 'manualRefund' : 'refunded')
				: 'granted';

			for (let i = 0; i < loads; i += 1) {
				const data = await loadPage(sessionId);
				expect(outcomeOf(data)).toBe(expected);
				expect(data.test ?? false).toBe(false);
			}

			expect(await getCredits('org-1')).toBe(expected === 'granted' && purchase.kind === 'bundle' ? bundleById(purchase.bundle).credits : 0);
			if (expected === 'granted') expect(await attemptStatus()).toBe('fulfilled');
			else expect(await attemptStatus()).not.toBe('fulfilled');
		}),
		{ numRuns: 60 }
	);
});

test('the webhook and the page agree on a test checkout whichever org plan it lands on', async () => {
	await fc.assert(
		fc.asyncProperty(sessionIdArb, fc.constantFrom('free' as const, 'lifetime' as const), async (sessionId, plan) => {
			await fresh(plan);
			const session = { id: sessionId, mode: 'payment', payment_status: 'paid', customer: 'cus_1', metadata: { org_id: 'org-1', product: 'test' }, payment_intent: { id: 'pi_1', payment_method: null, latest_charge: chargeFor('clean') } };
			mocks.sessionsRetrieve.mockResolvedValue(session);
			expect(outcomeOf(await loadPage(sessionId))).toBe('pending');
			expect(await handleStripeEvent({ id: 'evt_1', type: 'checkout.session.completed', data: { object: { id: sessionId } } } as never)).toBe(true);
			// An unmetered org is refunded rather than granted.
			if (plan === 'lifetime') mocks.sessionsRetrieve.mockResolvedValue({ ...session, payment_intent: { ...session.payment_intent, latest_charge: chargeFor('refunded') } });
			expect(outcomeOf(await loadPage(sessionId))).toBe(plan === 'lifetime' ? 'refunded' : 'granted');
			expect((await testDb().db.select().from(creditTransactions)).length).toBe(plan === 'lifetime' ? 0 : 1);
		}),
		{ numRuns: 20 }
	);
});

test("another org's session is never fulfilled or described", async () => {
	await fc.assert(
		fc.asyncProperty(sessionIdArb, fc.constantFrom('org-2', '', undefined), fc.constantFrom('paid', 'unpaid'), fc.constantFrom('test', undefined), attemptArb, async (sessionId, orgId, paymentStatus, product, attempt) => {
			await fresh();
			await seedAttempt(sessionId, attempt);
			mocks.sessionsRetrieve.mockResolvedValue({ id: sessionId, payment_status: paymentStatus, metadata: { org_id: orgId, bundle: 'credits_500', product } });
			const data = await loadPage(sessionId);
			expect(outcomeOf(data)).toBe('pending');
			expect(data.test ?? false).toBe(false);
			expect(await getCredits('org-1')).toBe(0);
			expect(await attemptStatus()).toBe(attempt);
		})
	);
});

test('when Stripe cannot be read, an unknown id is no purchase and anything else waits or keeps its recorded refund', async () => {
	await fc.assert(
		fc.asyncProperty(sessionIdArb, fc.constantFrom('missing', 'invalid', 'transient'), attemptArb, fc.stringMatching(/^secret[a-z]{6}$/), async (sessionId, failure, attempt, secret) => {
			await fresh();
			await seedAttempt(sessionId, attempt);
			mocks.sessionsRetrieve.mockRejectedValue(
				failure === 'transient'
					? new Error(`reset ${secret}`)
					: { type: 'StripeInvalidRequestError', code: failure === 'missing' ? 'resource_missing' : 'parameter_invalid', message: secret }
			);

			const data = await loadPage(sessionId);

			const expected: Outcome = failure === 'missing' ? 'failed' : attempt === 'manual_refund_required' ? 'manualRefund' : 'pending';
			expect(outcomeOf(data)).toBe(expected);
			expect(await getCredits('org-1')).toBe(0);
			// The log carries a short hash for correlation, never the raw id or provider text.
			const log = logged.join('\n');
			expect(log).not.toContain(secret);
			expect(log).not.toContain(sessionId);
			if (expected !== 'manualRefund') expect(log).toContain(createHash('sha256').update(sessionId).digest('hex').slice(0, 12));
		})
	);
});

test('without a session, a database or a sign-in there is nothing to report and Stripe is not asked', async () => {
	await fresh();
	const none = await loadPage(null);
	expect(OUTCOMES.filter((o) => none[o])).toEqual([]);
	expect(none.maintenance).toBe(false);
	const url = new URL('http://localhost/usage/success?session_id=cs_1');
	await expect(load({ locals: { dbDown: true }, url } as never)).resolves.toMatchObject({ maintenance: true, user: null, granted: false });
	await expect(load({ locals: { user: null }, url } as never)).rejects.toMatchObject({ status: 401 });
	expect(mocks.sessionsRetrieve).not.toHaveBeenCalled();
});

test('every outcome has its own message, and a refund owed never reads as no purchase', () => {
	const stateArb = fc.record({ outcome: fc.constantFrom(...OUTCOMES), test: fc.boolean() });
	const body = (s: { outcome: Outcome; test: boolean }) =>
		render(Page, { props: { data: { ...Object.fromEntries(OUTCOMES.map((o) => [o, o === s.outcome])), test: s.test } } as never }).body;
	// A failed checkout and a manual refund read the same for a test and a purchase.
	const meaning = (s: { outcome: Outcome; test: boolean }) => `${s.outcome}:${s.outcome === 'failed' || s.outcome === 'manualRefund' ? '' : s.test}`;
	fc.assert(
		fc.property(stateArb, stateArb, (a, b) => {
			expect(body(a) === body(b)).toBe(meaning(a) === meaning(b));
			expect(body(a)).toContain('href="/usage"');
		})
	);
});
