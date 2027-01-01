import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';

import '$lib/server/testarbitraries';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { organizations, stripeLifetimeEntitlements, stripeSubscriptionPeriods } from '$lib/server/db/schema';
import { claimLifetimeSlot, grantSubscriptionPeriod, lifetimeSlotsRemaining, releaseLifetimeForPayment, restoreLifetimeForDispute, revokeLifetimeForDispute } from '$lib/server/billing/entitlements';
import { LIFETIME_SLOT_LIMIT } from '$lib/server/billing/plans';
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

test('the plan stays lifetime while any purchase is paid and undisputed, through every dispute, win and refund', async () => {
	const step = fc.record({ op: fc.constantFrom('buy' as const, 'dispute' as const, 'win' as const, 'refund' as const), pick: fc.nat(3) });
	const run = { dispute: revokeLifetimeForDispute, win: restoreLifetimeForDispute, refund: releaseLifetimeForPayment };
	const rebought = [{ op: 'buy' as const, pick: 0 }, { op: 'dispute' as const, pick: 0 }, { op: 'buy' as const, pick: 0 }, { op: 'win' as const, pick: 0 }];
	const history = fc.tuple(fc.constantFrom([], rebought), fc.array(step, { minLength: 2, maxLength: 8 })).map(([start, rest]) => [...start, ...rest]);
	await fc.assert(
		fc.asyncProperty(history, fc.boolean(), async (steps, subscribed) => {
			await freshOrg(subscribed ? { plan: 'hosted', stripeSubscriptionId: 'sub_1', stripeSubscriptionStatus: 'active' } : {});
			const bought: { disputed: boolean; refunded: boolean }[] = [];
			const entitled = () => bought.some((purchase) => !purchase.disputed && !purchase.refunded);
			for (const { op, pick } of steps) {
				if (op === 'buy') {
					// Checkout sells lifetime only to an org that does not hold it.
					if (entitled()) continue;
					const id = bought.push({ disputed: false, refunded: false }) - 1;
					await claimLifetimeSlot({ orgId: 'org-1', checkoutSessionId: `cs_${id}`, chargeId: `ch_${id}`, paymentIntentId: `pi_${id}` });
				} else {
					if (!bought.length) continue;
					const id = pick % bought.length;
					const restorable = bought[id].disputed && !bought[id].refunded;
					const paidTwice = restorable && entitled();
					vi.mocked(console.error).mockClear();
					const changed = await run[op]({ chargeId: `ch_${id}`, paymentIntentId: `pi_${id}` });
					if (op === 'win') expect(changed).toBe(restorable);
					// Being paid twice is money to hand back, so it is reported.
					if (op === 'win' && paidTwice) expect(console.error).toHaveBeenCalledWith(expect.stringContaining('org-1'));
					if (op === 'refund') bought[id].refunded = true;
					else bought[id].disputed = op === 'dispute';
				}
				expect((await org()).plan).toBe(entitled() ? 'lifetime' : subscribed ? 'hosted' : 'free');
				const rows = await testDb().db.select().from(stripeLifetimeEntitlements);
				expect(rows.filter((row) => row.status === 'active').length).toBe(entitled() ? 1 : 0);
				expect(await lifetimeSlotsRemaining()).toBe(LIFETIME_SLOT_LIMIT - bought.filter((purchase) => !purchase.refunded).length);
			}
		}),
		{ numRuns: 200 }
	);
});

test('a refunded and disputed charge takes its credits exactly once, in either order, before or after the grant lands', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 2000 }), fc.integer({ min: 1, max: 1000 }), fc.boolean(), fc.constantFrom('before the dispute', 'during it', 'after it closed'), fc.constantFrom('needs_response', 'warning_needs_response'), fc.constantFrom(null, 'won', 'warning_closed'), async (other, pack, granted, refunded, opened, closed) => {
			await freshOrg();
			const charge = (refunded: boolean) => mocks.charge.mockResolvedValue({ id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded: refunded ? 500 : 0 });
			mocks.dispute.mockResolvedValue({ id: 'du_1', charge: 'ch_1', status: opened });
			const { db } = testDb();
			if (other) await applyLedgerDelta(db, { orgId: 'org-1', delta: other, reason: 'purchase', refType: 'checkout_session', refId: 'cs_other', chargeId: 'ch_other' });
			const grant = () => applyLedgerDelta(db, { orgId: 'org-1', delta: pack, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', chargeId: 'ch_1', paymentIntentId: 'pi_1' });
			if (granted) await grant();
			const refund = async () => {
				charge(true);
				await reverseCharge('ch_1', 'refund');
			};
			const dispute = () => reverseCharge('ch_1', 'dispute', 'du_1');
			charge(false);
			if (refunded === 'before the dispute') await refund();
			await dispute();
			if (refunded === 'during it') await refund();
			const close = async () => {
				if (closed) {
					mocks.dispute.mockResolvedValue({ id: 'du_1', charge: 'ch_1', status: closed });
					await restoreWonDispute('du_1');
				}
			};
			if (refunded === 'after it closed') {
				await close();
				await refund();
			}
			if (!granted) {
				await grant();
				await drainPendingReversals('ch_1');
			}
			if (refunded !== 'after it closed') await close();
			expect(await getCredits('org-1')).toBe(other);
		}),
		{ numRuns: 150 }
	);
});

test('a full refund leaves no debt however much of the pack was spent, disputed or not', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 2000 }), fc.integer({ min: 1, max: 1000 }), fc.nat(3000), fc.constantFrom('never', 'before the refund', 'after the refund'), fc.constantFrom('needs_response', 'warning_needs_response'), async (other, pack, wanted, disputed, status) => {
			await freshOrg();
			mocks.dispute.mockResolvedValue({ id: 'du_1', charge: 'ch_1', status });
			const charge = (amount_refunded: number) => mocks.charge.mockResolvedValue({ id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded });
			const { db } = testDb();
			if (other) await applyLedgerDelta(db, { orgId: 'org-1', delta: other, reason: 'purchase', refType: 'checkout_session', refId: 'cs_other', chargeId: 'ch_other' });
			await applyLedgerDelta(db, { orgId: 'org-1', delta: pack, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', chargeId: 'ch_1', paymentIntentId: 'pi_1' });
			const spent = wanted % (other + pack + 1);
			if (spent) await applyLedgerDelta(db, { orgId: 'org-1', delta: -spent, reason: 'consume', refType: 'comment', refId: 'c_1' });
			const dispute = async () => {
				charge(0);
				await reverseCharge('ch_1', 'dispute', 'du_1');
			};
			if (disputed === 'before the refund') await dispute();
			charge(500);
			await reverseCharge('ch_1', 'refund');
			if (disputed === 'after the refund') await dispute();
			expect(await getCredits('org-1')).toBe(Math.max(0, other - spent));
		}),
		{ numRuns: 150 }
	);
});

test('refunding one pack forgives none of the debt that other disputes hold', async () => {
	const size = fc.integer({ min: 1, max: 1000 });
	await fc.assert(
		fc.asyncProperty(size, size, fc.option(size, { nil: 0 }), fc.nat(3000), fc.boolean(), fc.boolean(), async (refunded, won, lost, wanted, refundedDisputed, winFirst) => {
			await freshOrg();
			const { db } = testDb();
			const packs = { a: refunded, b: won, c: lost };
			const bought = Object.entries(packs).filter(([, size]) => size > 0);
			for (const [id, delta] of bought) await applyLedgerDelta(db, { orgId: 'org-1', delta, reason: 'purchase', refType: 'checkout_session', refId: `cs_${id}`, chargeId: `ch_${id}`, paymentIntentId: `pi_${id}` });
			const spent = wanted % (refunded + won + lost + 1);
			if (spent) await applyLedgerDelta(db, { orgId: 'org-1', delta: -spent, reason: 'consume', refType: 'comment', refId: 'c_1' });
			mocks.charge.mockImplementation(async (id: string) => ({ id, payment_intent: id.replace('ch', 'pi'), amount: 500, amount_refunded: id === 'ch_a' ? 500 : 0 }));
			let status = 'needs_response';
			mocks.dispute.mockImplementation(async (id: string) => ({ id, charge: id.replace('du', 'ch'), status }));
			const disputed = bought.map(([id]) => id).filter((id) => id !== 'a' || refundedDisputed);
			for (const id of disputed) {
				mocks.charge.mockResolvedValueOnce({ id: `ch_${id}`, payment_intent: `pi_${id}`, amount: 500, amount_refunded: 0 });
				await reverseCharge(`ch_${id}`, 'dispute', `du_${id}`);
			}
			const win = async () => {
				status = 'won';
				await restoreWonDispute('du_b');
			};
			if (winFirst) await win();
			await reverseCharge('ch_a', 'refund');
			if (!winFirst) await win();
			// The won pack counts as if never disputed; the other stays owed.
			expect(await getCredits('org-1')).toBe(Math.max(0, won + lost - spent) - lost);
		}),
		{ numRuns: 150 }
	);
});

test('a dispute holds the purchase until it closes: a win or a closed inquiry gives it back, a loss keeps it, redeliveries change nothing', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('credits', 'subscription', 'lifetime'), fc.integer({ min: 0, max: 2000 }), fc.boolean(), fc.integer({ min: 1, max: 3 }), fc.constantFrom('warning_closed', 'won', 'lost'), async (bought, other, granted, redeliveries, outcome) => {
			await freshOrg();
			const { db } = testDb();
			const refs = { chargeId: 'ch_1', paymentIntentId: 'pi_1' };
			const grant = async () => {
				if (bought === 'credits') {
					await applyLedgerDelta(db, { orgId: 'org-1', delta: 500, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', ...refs });
					await drainPendingReversals('ch_1');
				} else if (bought === 'subscription') {
					await grantSubscriptionPeriod({ orgId: 'org-1', subscriptionId: 'sub_1', invoiceId: 'in_1', includedCredits: 100, periodKey: 'p', periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z', eventCreated: 1, eventId: 'evt_in', ...refs });
				} else await claimLifetimeSlot({ orgId: 'org-1', checkoutSessionId: 'cs_1', ...refs });
			};
			if (other) await applyLedgerDelta(db, { orgId: 'org-1', delta: other, reason: 'purchase', refType: 'checkout_session', refId: 'cs_other', chargeId: 'ch_other' });
			// Only a credit grant can land after the inquiry was opened and closed.
			const early = granted || bought !== 'credits';
			if (early) await grant();
			mocks.charge.mockResolvedValue({ id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded: 0 });
			const deliver = async (type: string, status: string, n: number) => {
				mocks.dispute.mockResolvedValue({ id: 'du_1', charge: 'ch_1', status });
				await handleStripeEvent({ id: `${type}-${n}`, type, created: n, data: { object: { id: 'du_1' } } } as never);
			};
			const holds = async (held: boolean) => {
				if (bought === 'credits') expect(await getCredits('org-1')).toBe(other + (held ? 0 : 500));
				if (bought === 'subscription') expect((await db.select().from(stripeSubscriptionPeriods))[0].status).toBe(held ? 'disputed' : 'paid');
				if (bought === 'lifetime') expect((await org()).plan).toBe(held ? 'free' : 'lifetime');
			};
			await deliver('charge.dispute.created', outcome === 'warning_closed' ? 'warning_needs_response' : 'needs_response', 1);
			if (early) await holds(true);
			await deliver('charge.dispute.closed', outcome, 2);
			for (let n = 0; n < redeliveries; n++) await deliver(n % 2 ? 'charge.dispute.closed' : 'charge.dispute.created', outcome, 3 + n);
			if (!early) await grant();
			await holds(outcome === 'lost');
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
