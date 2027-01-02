import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { UNLIMITED_ACCESS_EMAILS: '', MODERATY_DEPLOYMENT: 'official-hosted' } }));

import { DAY_MS, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
import { organizations, stripeLifetimeEntitlements, stripeLifetimeSlots, stripeSubscriptionPeriods, stripePendingReversals, stripeDisputeReversals } from '$lib/server/db/schema';
import {
	applySubscriptionSnapshot, claimLifetimeSlot, disputeSubscriptionPeriod, grantSubscriptionPeriod, isNewerEvent, lifetimeSlotsRemaining, LIFETIME_SOLD_OUT_ERROR,
	refundSubscriptionPeriod, releaseLifetimeForPayment, restoreDisputedSubscriptionPeriod, restoreLifetimeForDispute, revokeLifetimeForDispute
} from './entitlements';
import { ACTIVE_SUBSCRIPTION_STATUSES, LIFETIME_SLOT_LIMIT } from './plans';

const TABLES = ['organizations', 'stripe_subscription_periods', 'stripe_lifetime_entitlements', 'stripe_lifetime_slots', 'stripe_pending_reversals', 'stripe_dispute_reversals', 'credit_transactions', 'stripe_auto_topup_recoveries'];
setupTestDb(TABLES);

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
});

const NOW = Date.parse('2026-11-05T12:00:00.000Z');
const at = (offset: number) => new Date(NOW + offset).toISOString();
const db = () => testDb().db;
const orgRow = async (id: string) => (await db().select().from(organizations).where(eq(organizations.id, id)).get())!;

const statusArb = fc.constantFrom(...ACTIVE_SUBSCRIPTION_STATUSES, 'canceled', 'incomplete', 'paused');

// ---------------------------------------------------------------------------
// Reversals that reached us before the purchase was fulfilled
// ---------------------------------------------------------------------------

const earlyArb = fc.record({ refund: fc.boolean(), dispute: fc.constantFrom('none' as const, 'open' as const, 'won' as const) });
type Early = { refund: boolean; dispute: 'none' | 'open' | 'won' };
/** When the owner last consented to automatic top-up, relative to the early refund. */
const consentArb = fc.constantFrom(null, -60_000, 60_000);
const REFUNDED_AT = -DAY_MS;

async function queueEarly(chargeId: string, early: Early): Promise<void> {
	if (early.refund) await db().insert(stripePendingReversals).values({ chargeId, reason: 'refund', occurredAt: at(REFUNDED_AT) });
	if (early.dispute !== 'none') {
		await db().insert(stripePendingReversals).values({ chargeId, reason: 'dispute', disputeId: `dp-${chargeId}` });
		await db().insert(stripeDisputeReversals).values({ disputeId: `dp-${chargeId}`, chargeId, status: early.dispute === 'won' ? 'won' : 'pending', source: 'unknown' });
	}
}

const disputeRow = (chargeId: string) => db().select().from(stripeDisputeReversals).where(eq(stripeDisputeReversals.chargeId, chargeId)).get();
const pendingFor = (chargeId: string) => db().select().from(stripePendingReversals).where(eq(stripePendingReversals.chargeId, chargeId)).all();

async function seedSubscriber(consent: number | null): Promise<void> {
	await wipeTables(TABLES);
	await db().insert(organizations).values({ id: 'org-1', name: 'org-1', autoTopupEnabled: 1, autoTopupState: 'idle', autoTopupConsentedAt: consent === null ? null : at(REFUNDED_AT + consent) });
}

test('each invoice grants its paid period once, taking any reversal that arrived before it', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.tuple(earlyArb, earlyArb, earlyArb),
			consentArb,
			fc.array(fc.record({ invoice: fc.nat(2), credits: fc.integer({ min: 1, max: 1000 }), spent: fc.nat(5) }), { minLength: 1, maxLength: 6 }),
			async (early, consent, deliveries) => {
				await seedSubscriber(consent);
				for (const [i, reversal] of early.entries()) await queueEarly(`ch-${i}`, reversal);
				const granted = new Map<number, { includedCredits: number; consumedCredits: number; status: string }>();
				let event = 0;
				for (const delivery of deliveries) {
					const i = delivery.invoice;
					const first = !granted.has(i);
					event += 1;
					expect(await grantSubscriptionPeriod({
						orgId: 'org-1', subscriptionId: 'sub-1', invoiceId: `in-${i}`, paymentIntentId: `pi-${i}`, chargeId: `ch-${i}`, includedCredits: delivery.credits,
						periodKey: `period-${i}`, periodStart: at(-DAY_MS), periodEnd: at(DAY_MS), eventCreated: event, eventId: `evt-${event}`
					})).toBe(first);
					if (first) {
						const status = early[i].refund ? 'refunded' : early[i].dispute === 'open' ? 'disputed' : 'paid';
						granted.set(i, { includedCredits: delivery.credits, consumedCredits: delivery.spent, status });
						const fresh = await db().select().from(stripeSubscriptionPeriods).where(eq(stripeSubscriptionPeriods.invoiceId, `in-${i}`)).get();
						expect(fresh).toMatchObject({ includedCredits: delivery.credits, consumedCredits: 0 });
						// Spending between deliveries must survive a replay.
						await db().update(stripeSubscriptionPeriods).set({ consumedCredits: delivery.spent }).where(eq(stripeSubscriptionPeriods.invoiceId, `in-${i}`));
					}
					const rows = await db().select().from(stripeSubscriptionPeriods).all();
					expect(rows.map((row) => [row.invoiceId, row.includedCredits, row.consumedCredits, row.status]).sort()).toEqual(
						[...granted].map(([n, row]) => [`in-${n}`, row.includedCredits, row.consumedCredits, row.status]).sort()
					);
					expect((await orgRow('org-1')).plan).toBe('hosted');
				}
				for (const [i, reversal] of early.entries()) {
					const queued = Number(reversal.refund) + Number(reversal.dispute !== 'none');
					expect(await pendingFor(`ch-${i}`)).toHaveLength(granted.has(i) ? 0 : queued);
					if (reversal.dispute === 'none') continue;
					const status = !granted.has(i) ? (reversal.dispute === 'won' ? 'won' : 'pending') : reversal.refund ? 'ignored' : reversal.dispute === 'won' ? 'restored' : 'reversed';
					expect(await disputeRow(`ch-${i}`)).toMatchObject({ status, source: granted.has(i) ? 'subscription' : 'unknown' });
				}
				// An early refund stops automatic charges unless the owner consented after it.
				const paused = [...granted.keys()].some((i) => early[i].refund) && (consent === null || consent < 0);
				expect(await orgRow('org-1')).toMatchObject({ autoTopupEnabled: paused ? 0 : 1, autoTopupPauseReason: paused ? 'refund' : null });
			}
		),
		{ numRuns: 100 }
	);
});

test('a lifetime purchase takes any reversal that arrived before it', async () => {
	await fc.assert(
		fc.asyncProperty(
			// A won dispute together with a refund cannot both be waiting: the queue is swept long before a dispute is decided.
			earlyArb.filter((early) => !(early.refund && early.dispute === 'won')),
			fc.boolean(),
			consentArb,
			async (early, subscribed, consent) => {
				await seedSubscriber(consent);
				if (subscribed) await db().update(organizations).set({ plan: 'hosted', stripeSubscriptionId: 'sub-1', stripeSubscriptionStatus: 'active' });
				await queueEarly('ch-1', early);
				const released = early.refund;
				const disputed = !early.refund && early.dispute === 'open';
				expect(await claimLifetimeSlot({ orgId: 'org-1', checkoutSessionId: 'cs-1', paymentIntentId: 'pi-1', chargeId: 'ch-1' })).toEqual({ slot: 1, status: released ? 'released' : 'active' });
				expect((await db().select().from(stripeLifetimeEntitlements).get())?.status).toBe(released ? 'released' : disputed ? 'disputed' : 'active');
				expect((await db().select().from(stripeLifetimeSlots).where(eq(stripeLifetimeSlots.slot, 1)).get())?.activeOrgId).toBe(released ? null : 'org-1');
				const org = await orgRow('org-1');
				expect(org.plan).toBe(released || disputed ? (subscribed ? 'hosted' : 'free') : 'lifetime');
				expect(await pendingFor('ch-1')).toEqual([]);
				if (early.dispute !== 'none') {
					expect(await disputeRow('ch-1')).toMatchObject({ source: 'lifetime', status: early.refund ? 'ignored' : early.dispute === 'won' ? 'restored' : 'reversed' });
				}
				const paused = early.refund && (consent === null || consent < 0);
				expect(org.autoTopupPauseReason).toBe(paused ? 'refund' : null);
				// A lifetime plan never keeps an automatic charge mandate.
				if (org.plan === 'lifetime') expect(org).toMatchObject({ autoTopupEnabled: 0, autoTopupState: 'idle' });
			}
		),
		{ numRuns: 100 }
	);
});

test('a dispute queued without its id releases the lifetime slot', async () => {
	await seedSubscriber(null);
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^ch_[a-z0-9]{6}$/), async (chargeId) => {
			await wipeTables(TABLES);
			await db().insert(organizations).values({ id: 'org-1', name: 'org-1' });
			await db().insert(stripePendingReversals).values({ chargeId, reason: 'dispute' });
			expect(await claimLifetimeSlot({ orgId: 'org-1', checkoutSessionId: 'cs-1', chargeId })).toEqual({ slot: 1, status: 'released' });
			expect(await lifetimeSlotsRemaining()).toBe(LIFETIME_SLOT_LIMIT);
		}),
		{ numRuns: 100 }
	);
});

// ---------------------------------------------------------------------------
// Subscription snapshots
// ---------------------------------------------------------------------------

const eventArb = fc.record({ created: fc.nat(4), id: fc.stringMatching(/^evt_[a-c]{2}$/), status: statusArb, cancel: fc.boolean(), day: fc.nat(30) });

test('subscription state always follows the newest event, whatever order events arrive in', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(eventArb, { minLength: 1, maxLength: 8 }), fc.boolean(), async (events, lifetime) => {
			await wipeTables(TABLES);
			await db().insert(organizations).values({ id: 'org-1', name: 'org-1' });
			if (lifetime) await claimLifetimeSlot({ orgId: 'org-1', checkoutSessionId: 'cs-1', chargeId: 'ch-1' });
			let newest: (typeof events)[number] | undefined;
			for (const event of events) {
				const newer = !newest || event.created > newest.created || (event.created === newest.created && event.id > newest.id);
				expect(await applySubscriptionSnapshot({
					orgId: 'org-1', subscriptionId: 'sub-1', status: event.status, periodStart: at(event.day * DAY_MS), periodEnd: at((event.day + 30) * DAY_MS),
					cancelAtPeriodEnd: event.cancel, eventCreated: event.created, eventId: event.id
				})).toBe(newer);
				if (newer) newest = event;
				const active = (ACTIVE_SUBSCRIPTION_STATUSES as readonly string[]).includes(newest!.status);
				expect(await orgRow('org-1')).toMatchObject({
					plan: lifetime ? 'lifetime' : active ? 'hosted' : 'free',
					stripeSubscriptionStatus: newest!.status,
					stripeSubscriptionPeriodStart: at(newest!.day * DAY_MS),
					stripeSubscriptionPeriodEnd: at((newest!.day + 30) * DAY_MS),
					stripeSubscriptionCancelAtPeriodEnd: newest!.cancel ? 1 : 0,
					stripeSubscriptionLastEventId: newest!.id
				});
			}
		}),
		{ numRuns: 100 }
	);
});

test('events are strictly ordered, and anything is newer than nothing', () => {
	const stamp = fc.record({ created: fc.nat(3), id: fc.stringMatching(/^evt_[ab]{1,2}$/) });
	fc.assert(
		fc.property(stamp, stamp, (a, b) => {
			expect(isNewerEvent(null, null, b.created, b.id)).toBe(true);
			expect(isNewerEvent(undefined, undefined, b.created, b.id)).toBe(true);
			const same = a.created === b.created && a.id === b.id;
			expect(Number(isNewerEvent(a.created, a.id, b.created, b.id)) + Number(isNewerEvent(b.created, b.id, a.created, a.id))).toBe(same ? 0 : 1);
			if (b.created > a.created) expect(isNewerEvent(a.created, a.id, b.created, b.id)).toBe(true);
			expect(isNewerEvent(b.created, null, b.created, b.id)).toBe(true);
		})
	);
});

test('a missing org is an error for every write', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uuid(), async (orgId) => {
			const missing = `org not found: ${orgId}`;
			await expect(applySubscriptionSnapshot({ orgId, subscriptionId: 's', status: 'active', periodStart: at(0), periodEnd: at(1), cancelAtPeriodEnd: false, eventCreated: 1, eventId: 'e' })).rejects.toThrow(missing);
			await expect(grantSubscriptionPeriod({ orgId, subscriptionId: 's', invoiceId: 'i', includedCredits: 1, periodKey: 'p', periodStart: at(0), periodEnd: at(1), eventCreated: 1, eventId: 'e' })).rejects.toThrow(missing);
			await expect(claimLifetimeSlot({ orgId, checkoutSessionId: 'cs' })).rejects.toThrow(missing);
		}),
		{ numRuns: 100 }
	);
});

// ---------------------------------------------------------------------------
// Matching a Stripe payment to a paid period
// ---------------------------------------------------------------------------

const intent = fc.constantFrom(null, 'pi-1', 'pi-2');
const charge = fc.constantFrom(null, 'ch-1', 'ch-2');
const periodStatus = fc.constantFrom('paid', 'paid', 'disputed', 'refunded', 'void');
const queryArb = fc.record({ paymentIntentId: intent, chargeId: charge });
const REVERSALS = {
	refund: { run: refundSubscriptionPeriod, from: ['paid', 'disputed'], to: 'refunded' },
	dispute: { run: disputeSubscriptionPeriod, from: ['paid'], to: 'disputed' },
	restore: { run: restoreDisputedSubscriptionPeriod, from: ['disputed'], to: 'paid' }
} as const;

test('a reversal touches only a period that shares an identifier and contradicts none, and refuses to guess', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.record({ pi: intent, ch: charge, status: periodStatus }), { maxLength: 3 }),
			fc.array(fc.record({ op: fc.constantFrom('refund' as const, 'dispute' as const, 'restore' as const), query: queryArb }), { minLength: 1, maxLength: 5 }),
			async (periods, operations) => {
				await wipeTables(TABLES);
				await db().insert(organizations).values({ id: 'org-1', name: 'org-1' });
				for (const [n, period] of periods.entries()) {
					await db().insert(stripeSubscriptionPeriods).values({
						orgId: 'org-1', subscriptionId: 'sub-1', invoiceId: `in-${n}`, periodKey: `p-${n}`, paymentIntentId: period.pi, chargeId: period.ch,
						periodStart: at(-DAY_MS), periodEnd: at(DAY_MS), includedCredits: 10, status: period.status
					});
				}
				const statuses = periods.map((period) => period.status);
				const read = async () => (await db().select().from(stripeSubscriptionPeriods).all()).sort((a, b) => a.id - b.id).map((row) => row.status);
				for (const { op, query } of operations) {
					const { run, from, to } = REVERSALS[op];
					const input = { paymentIntentId: query.paymentIntentId ?? undefined, chargeId: query.chargeId ?? undefined };
					const given = [['pi', query.paymentIntentId], ['ch', query.chargeId]].filter((pair): pair is ['pi' | 'ch', string] => pair[1] !== null);
					if (given.length === 0) {
						await expect(run(input)).rejects.toThrow('payment intent or charge id is required');
						continue;
					}
					const matches = periods.flatMap((period, n) => {
						const shared = given.some(([key, value]) => period[key] === value);
						const contradicted = given.some(([key, value]) => period[key] !== null && period[key] !== value);
						return shared && !contradicted && (op !== 'restore' || statuses[n] === 'disputed') ? [n] : [];
					});
					if (matches.length > 1 && given.length === 1) {
						await expect(run(input)).rejects.toThrow('ambiguous');
						expect(await read()).toEqual(statuses);
						continue;
					}
					expect(await run(input)).toBe(matches.length > 0);
					const after = await read();
					const changed = after.flatMap((status, n) => (status === statuses[n] ? [] : [n]));
					const eligible = matches.filter((n) => (from as readonly string[]).includes(statuses[n]));
					// With both identifiers and several rows, one of them is taken.
					if (matches.length === 1) expect(changed).toEqual(eligible);
					else expect(changed.length).toBeLessThanOrEqual(1);
					for (const n of changed) {
						expect(eligible).toContain(n);
						expect(after[n]).toBe(to);
						statuses[n] = to;
					}
				}
			}
		),
		{ numRuns: 100 }
	);
});

// ---------------------------------------------------------------------------
// Lifetime slots
// ---------------------------------------------------------------------------

const ORGS = ['org-1', 'org-2', 'org-3'];
// Each checkout session belongs to one org and one payment.
const sessionsArb = fc.array(fc.constantFrom(...ORGS), { minLength: 4, maxLength: 4 });
const commandArb = fc.record({
	op: fc.constantFrom('claim' as const, 'claim' as const, 'release' as const, 'revoke' as const, 'restore' as const),
	session: fc.nat(3),
	by: fc.constantFrom('both' as const, 'intent' as const, 'charge' as const)
});
type Entitlement = { org: string; slot: number; status: 'active' | 'disputed' | 'parked' | 'released' };
// A purchase rebought while the first is disputed, then the dispute won.
const reboughtThenWon = [
	{ op: 'claim' as const, session: 0, by: 'both' as const }, { op: 'revoke' as const, session: 0, by: 'both' as const },
	{ op: 'claim' as const, session: 1, by: 'both' as const }, { op: 'restore' as const, session: 0, by: 'both' as const }
];
const historyArb = fc.tuple(fc.constantFrom([], reboughtThenWon), fc.array(commandArb, { minLength: 1, maxLength: 10 })).map(([start, rest]) => [...start, ...rest]);

test('slots and plans follow the purchases, refunds and disputes of every org', async () => {
	await fc.assert(
		fc.asyncProperty(sessionsArb, fc.subarray(ORGS), historyArb, async (sessions, subscribed, commands) => {
			await wipeTables(TABLES);
			for (const id of ORGS) {
				await db().insert(organizations).values({ id, name: id, ...(subscribed.includes(id) ? { plan: 'hosted', stripeSubscriptionId: `sub-${id}`, stripeSubscriptionStatus: 'active' } : {}) });
			}
			const bought = new Map<number, Entitlement>();
			const touched = new Set<string>();
			const holding = () => [...bought.values()].filter((entitlement) => entitlement.status !== 'released');
			const activeFor = (org: string) => [...bought.values()].some((entitlement) => entitlement.org === org && entitlement.status === 'active');
			// An org keeps auto top-up consent only while it is not on lifetime.
			const consent = (org: string) => db().update(organizations).set({ autoTopupEnabled: 1, autoTopupState: 'idle' }).where(eq(organizations.id, org));

			for (const { op, session, by } of commands) {
				const org = sessions[session];
				const refs = { paymentIntentId: by === 'charge' ? undefined : `pi-${session}`, chargeId: by === 'intent' ? undefined : `ch-${session}` };
				const current = bought.get(session);
				if (op === 'claim') {
					const claim = () => claimLifetimeSlot({ orgId: org, checkoutSessionId: `cs-${session}`, paymentIntentId: `pi-${session}`, chargeId: `ch-${session}` });
					if (current) {
						expect(await claim()).toEqual({ slot: current.slot, status: current.status === 'released' ? 'released' : 'active' });
					} else if (activeFor(org)) {
						await expect(claim()).rejects.toThrow();
					} else {
						const taken = new Set(holding().map((entitlement) => entitlement.slot));
						let slot = 1;
						while (taken.has(slot)) slot += 1;
						await consent(org);
						expect(await claim()).toEqual({ slot, status: 'active' });
						bought.set(session, { org, slot, status: 'active' });
						touched.add(org);
						expect(await orgRow(org)).toMatchObject({ autoTopupEnabled: 0, autoTopupState: 'idle' });
					}
				} else if (op === 'release') {
					expect(await releaseLifetimeForPayment(refs)).toBe(current !== undefined);
					if (current) current.status = 'released';
				} else if (op === 'revoke') {
					expect(await revokeLifetimeForDispute(refs)).toBe(current !== undefined && current.status !== 'released');
					if (current && current.status !== 'released') current.status = 'disputed';
				} else if (current?.status !== 'disputed') {
					expect(await restoreLifetimeForDispute(refs)).toBe(false);
				} else if (activeFor(org)) {
					// One org holds one active lifetime purchase at a time: a second
					// one stays paid and parked, and the double payment is reported.
					vi.mocked(console.error).mockClear();
					expect(await restoreLifetimeForDispute(refs)).toBe(true);
					current.status = 'parked';
					expect(console.error).toHaveBeenCalledWith(expect.stringContaining(org));
				} else {
					await consent(org);
					expect(await restoreLifetimeForDispute(refs)).toBe(true);
					current.status = 'active';
					expect(await orgRow(org)).toMatchObject({ autoTopupEnabled: 0, autoTopupState: 'idle' });
				}

				expect(await lifetimeSlotsRemaining()).toBe(LIFETIME_SLOT_LIMIT - holding().length);
				const rows = await db().select().from(stripeLifetimeEntitlements).all();
				// When the active purchase is lost, one parked behind it takes over.
				for (const id of ORGS) {
					const parked = [...bought].filter(([, e]) => e.org === id && e.status === 'parked');
					if (activeFor(id) || !parked.length) continue;
					const promoted = parked.find(([n]) => rows.some((row) => row.checkoutSessionId === `cs-${n}` && row.status === 'active'));
					expect(promoted).toBeDefined();
					promoted![1].status = 'active';
				}
				expect(rows.map((row) => `${row.checkoutSessionId} ${row.orgId} ${row.slot} ${row.status}`).sort()).toEqual(
					[...bought].map(([n, e]) => `cs-${n} ${e.org} ${e.slot} ${e.status}`).sort()
				);
				for (const id of ORGS) {
					const otherwise = subscribed.includes(id) ? 'hosted' : 'free';
					expect([id, (await orgRow(id)).plan]).toEqual([id, activeFor(id) ? 'lifetime' : otherwise]);
				}
			}
		}),
		{ numRuns: 100 }
	);
});

test('once the last free slot is claimed, the next purchase is refused', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 3 }), async (free) => {
			await wipeTables(TABLES);
			const buyers = Array.from({ length: free + 1 }, (_, i) => `buyer-${i}`);
			await db().insert(organizations).values([...buyers, 'holder'].map((id) => ({ id, name: id })));
			await testDb().client.execute(`UPDATE stripe_lifetime_slots SET active_org_id = 'holder' WHERE slot > ${free}`);
			for (const [i, id] of buyers.entries()) {
				const claim = claimLifetimeSlot({ orgId: id, checkoutSessionId: `cs-${id}`, chargeId: `ch-${id}` });
				if (i < free) expect(await claim).toEqual({ slot: i + 1, status: 'active' });
				else await expect(claim).rejects.toThrow(LIFETIME_SOLD_OUT_ERROR);
			}
			expect((await orgRow(buyers[free])).plan).toBe('free');
		}),
		{ numRuns: 100 }
	);
});

test('a lifetime reversal on a single identifier shared by two orgs is refused, and nothing changes', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('paymentIntentId' as const, 'chargeId' as const), fc.constantFrom(releaseLifetimeForPayment, revokeLifetimeForDispute), async (key, reverse) => {
			await wipeTables(TABLES);
			await db().insert(organizations).values(['org-1', 'org-2'].map((id) => ({ id, name: id })));
			for (const [i, orgId] of ['org-1', 'org-2'].entries()) {
				await claimLifetimeSlot({ orgId, checkoutSessionId: `cs-${i}`, paymentIntentId: `pi-${i}`, chargeId: `ch-${i}`, [key]: 'shared' });
			}
			await expect(reverse({ [key]: 'shared' })).rejects.toThrow('ambiguous');
			expect((await db().select().from(stripeLifetimeEntitlements).all()).map((row) => row.status)).toEqual(['active', 'active']);
		}),
		{ numRuns: 100 }
	);
});
