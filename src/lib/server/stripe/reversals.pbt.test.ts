import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';

import '$lib/server/testarbitraries';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { organizations, stripeLifetimeEntitlements } from '$lib/server/db/schema';
import { claimLifetimeSlot, releaseLifetimeForPayment, revokeLifetimeForDispute } from '$lib/server/billing/entitlements';
import { applyLedgerDelta, drainPendingReversals, getCredits } from '$lib/server/billing/ledger';
import { handleStripeEvent, restoreWonDispute, reverseCharge } from './webhooks';

const mocks = vi.hoisted(() => ({ charge: vi.fn(), dispute: vi.fn(), customer: vi.fn() }));

vi.mock('$lib/server/stripe/client', () => ({
	getStripe: () => ({
		charges: { retrieve: mocks.charge },
		disputes: { retrieve: mocks.dispute },
		customers: { retrieve: mocks.customer },
		checkout: { sessions: { list: async () => ({ data: [], has_more: false }) } },
		invoicePayments: { list: async () => ({ data: [] }) }
	})
}));
vi.mock('$env/dynamic/private', () => ({ env: {} }));

const TABLES = [
	'stripe_auto_topup_recoveries',
	'organizations',
	'credit_transactions',
	'stripe_events',
	'stripe_pending_reversals',
	'stripe_lifetime_entitlements',
	'stripe_subscription_periods',
	'stripe_lifetime_slots',
	'stripe_dispute_reversals',
	'stripe_checkout_attempts',
	'stripe_refund_observations'
];
setupTestDb(TABLES);

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'info').mockImplementation(() => {});
});

async function freshOrg(values: Partial<typeof organizations.$inferInsert> = {}): Promise<void> {
	await wipeTables(TABLES);
	await testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', ...values });
}
const org = async () => (await testDb().db.select().from(organizations).where(eq(organizations.id, 'org-1')).get())!;

test('the plan stays lifetime while any lifetime purchase is active, through every dispute and refund', async () => {
	const step = fc.record({ op: fc.constantFrom('buy' as const, 'dispute' as const, 'refund' as const), pick: fc.nat(3) });
	await fc.assert(
		fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 8 }), fc.boolean(), async (steps, subscribed) => {
			await freshOrg(subscribed ? { plan: 'hosted', stripeSubscriptionId: 'sub_1', stripeSubscriptionStatus: 'active' } : {});
			const bought: string[] = [];
			const active = async () => (await testDb().db.select().from(stripeLifetimeEntitlements)).some((row) => row.status === 'active');
			for (const { op, pick } of steps) {
				if (op === 'buy') {
					// An org holds one active lifetime purchase at a time.
					if (await active()) continue;
					const id = `${bought.length}`;
					bought.push(id);
					await claimLifetimeSlot({ orgId: 'org-1', checkoutSessionId: `cs_${id}`, chargeId: `ch_${id}`, paymentIntentId: `pi_${id}` });
				} else {
					if (!bought.length) continue;
					const id = bought[pick % bought.length];
					await (op === 'dispute' ? revokeLifetimeForDispute : releaseLifetimeForPayment)({ chargeId: `ch_${id}`, paymentIntentId: `pi_${id}` });
				}
				expect((await org()).plan).toBe((await active()) ? 'lifetime' : subscribed ? 'hosted' : 'free');
			}
		}),
		{ numRuns: 100 }
	);
});

test('a dispute on a refunded charge takes no more credits, before or after the grant lands', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 2000 }), fc.integer({ min: 1, max: 1000 }), fc.boolean(), fc.boolean(), async (other, pack, granted, won) => {
			await freshOrg();
			mocks.charge.mockResolvedValue({ id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded: 500 });
			mocks.dispute.mockResolvedValue({ id: 'du_1', charge: 'ch_1', status: won ? 'won' : 'needs_response' });
			const { db } = testDb();
			if (other) await applyLedgerDelta(db, { orgId: 'org-1', delta: other, reason: 'purchase', refType: 'checkout_session', refId: 'cs_other', chargeId: 'ch_other' });
			const grant = () => applyLedgerDelta(db, { orgId: 'org-1', delta: pack, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', chargeId: 'ch_1', paymentIntentId: 'pi_1' });
			if (granted) await grant();
			await reverseCharge('ch_1', 'refund');
			expect(await reverseCharge('ch_1', 'dispute', 'du_1')).toBe(false);
			if (!granted) {
				await grant();
				await drainPendingReversals('ch_1');
			}
			if (won) await restoreWonDispute('du_1');
			expect(await getCredits('org-1')).toBe(other);
		}),
		{ numRuns: 100 }
	);
});

test('after concurrent card changes the saved card is the newest one, or the one Stripe shows when they share a second', async () => {
	const card = fc.constantFrom('pm_1', 'pm_a', 'pm_b');
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 3 }), card, card, card, async (firstAt, secondAt, firstCard, secondCard, liveCard) => {
			await freshOrg({ stripeCustomerId: 'cus_1', stripeDefaultPmId: 'pm_1', autoTopupEnabled: 1, autoTopupState: 'idle' });
			mocks.customer.mockResolvedValue({ id: 'cus_1', invoice_settings: { default_payment_method: liveCard } });
			const update = (id: string, created: number, pm: string) => handleStripeEvent({ id, type: 'customer.updated', created, data: { object: { id: 'cus_1', invoice_settings: { default_payment_method: pm } } } } as never);
			await Promise.all([update('evt_1', firstAt, firstCard), update('evt_2', secondAt, secondCard)]);
			const saved = await org();
			expect(saved.stripeDefaultPmId).toBe(firstAt === secondAt ? liveCard : firstAt > secondAt ? firstCard : secondCard);
			// A card the owner never agreed to is never left open to automatic charges.
			if (saved.stripeDefaultPmId !== 'pm_1') expect(saved.autoTopupEnabled).toBe(0);
		}),
		{ numRuns: 200 }
	);
});
