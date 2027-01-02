import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import '$lib/server/testarbitraries';
import { setupTestDb, statementSql, testDb, wipeTables } from '$lib/server/testdb';
import {
	creditTransactions,
	organizations,
	stripeAutoTopupRecoveries,
	stripeCheckoutAttempts,
	stripeDisputeReversals,
	stripeEvents,
	stripeLifetimeEntitlements,
	stripeLifetimeSlots,
	stripePendingReversals,
	stripeRefundObservations,
	stripeSubscriptionPeriods
} from '$lib/server/db/schema';
import { claimLifetimeSlot } from '$lib/server/billing/entitlements';
import { applyLedgerDelta, getCredits } from '$lib/server/billing/ledger';
import { claimEvent, fulfillAutoTopup, fulfillCheckout, handleStripeEvent, markEventProcessed, releaseEventClaim, restoreWonDispute, reverseCharge, reverseDispute } from './webhooks';

type Obj = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
	sessionsRetrieve: vi.fn(),
	sessionsList: vi.fn(),
	paymentIntentsRetrieve: vi.fn(),
	chargesRetrieve: vi.fn(),
	disputesRetrieve: vi.fn(),
	customersUpdate: vi.fn(),
	customersRetrieve: vi.fn(),
	subscriptionsRetrieve: vi.fn(),
	subscriptionsCancel: vi.fn(),
	subscriptionsUpdate: vi.fn(),
	invoicePaymentsList: vi.fn(),
	invoicesRetrieve: vi.fn(),
	invoicesList: vi.fn(),
	paymentMethodsAttach: vi.fn(),
	refundsCreate: vi.fn(),
	pricesRetrieve: vi.fn()
}));

vi.mock('$lib/server/stripe/client', () => ({
	getStripe: () => ({
		checkout: { sessions: { retrieve: mocks.sessionsRetrieve, list: mocks.sessionsList } },
		paymentIntents: { retrieve: mocks.paymentIntentsRetrieve },
		charges: { retrieve: mocks.chargesRetrieve },
		disputes: { retrieve: mocks.disputesRetrieve },
		customers: { update: mocks.customersUpdate, retrieve: mocks.customersRetrieve },
		subscriptions: { retrieve: mocks.subscriptionsRetrieve, cancel: mocks.subscriptionsCancel, update: mocks.subscriptionsUpdate },
		invoicePayments: { list: mocks.invoicePaymentsList },
		invoices: { retrieve: mocks.invoicesRetrieve, list: mocks.invoicesList },
		paymentMethods: { attach: mocks.paymentMethodsAttach },
		refunds: { create: mocks.refundsCreate },
		prices: { retrieve: mocks.pricesRetrieve }
	})
}));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
// claimLifetimeSlot stays the real implementation; the race property replaces it once.
vi.mock('$lib/server/billing/entitlements', async (importOriginal) => {
	const mod = await importOriginal<typeof import('$lib/server/billing/entitlements')>();
	return { ...mod, claimLifetimeSlot: vi.fn(mod.claimLifetimeSlot) };
});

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

/* A fake Stripe account: every client call reads and writes these maps. */
const world = {
	sessions: new Map<string, Obj>(),
	subs: new Map<string, Obj>(),
	invoices: new Map<string, Obj>(),
	charges: new Map<string, Obj>(),
	disputes: new Map<string, Obj>(),
	intents: new Map<string, Obj>(),
	customers: new Map<string, Obj>(),
	prices: new Map<string, Obj>(),
	refunds: new Map<string, Obj>()
};

const missing = (what: string) => Object.assign(new Error(`No such ${what}`), { type: 'StripeInvalidRequestError', code: 'resource_missing' });
function need(map: Map<string, Obj>, id: string, what: string): Obj {
	const value = map.get(id);
	if (!value) throw missing(what);
	return structuredClone(value);
}
const idOf = (value: unknown): unknown => (value && typeof value === 'object' ? (value as Obj).id : value);
const TERMINAL = ['canceled', 'incomplete_expired'];
const BILLING = ['active', 'trialing', 'past_due', 'unpaid'];
const RUNNING = [...BILLING, 'incomplete', 'paused'];
const STATUSES = [...RUNNING, ...TERMINAL];

function resetStripe(): void {
	for (const map of Object.values(world)) map.clear();
	for (const mock of Object.values(mocks)) mock.mockReset();
	vi.mocked(claimLifetimeSlot).mockClear();
	mocks.sessionsRetrieve.mockImplementation(async (id: string) => need(world.sessions, id, 'session'));
	mocks.sessionsList.mockImplementation(async ({ payment_intent }: Obj) => ({ data: [...world.sessions.values()].filter((s) => idOf(s.payment_intent) === payment_intent), has_more: false }));
	mocks.paymentIntentsRetrieve.mockImplementation(async (id: string) => need(world.intents, id, 'intent'));
	mocks.chargesRetrieve.mockImplementation(async (id: string) => need(world.charges, id, 'charge'));
	mocks.disputesRetrieve.mockImplementation(async (id: string) => need(world.disputes, id, 'dispute'));
	mocks.customersRetrieve.mockImplementation(async (id: string) => structuredClone(world.customers.get(id) ?? { id }));
	mocks.customersUpdate.mockResolvedValue({});
	mocks.paymentMethodsAttach.mockResolvedValue({});
	mocks.subscriptionsRetrieve.mockImplementation(async (id: string) => need(world.subs, id, 'subscription'));
	mocks.subscriptionsCancel.mockImplementation(async (id: string) => {
		const sub = need(world.subs, id, 'subscription');
		if (TERMINAL.includes(sub.status as string)) throw new Error('a terminal subscription cannot be canceled');
		world.subs.set(id, { ...sub, status: 'canceled' });
		return { ...sub, status: 'canceled' };
	});
	mocks.subscriptionsUpdate.mockImplementation(async (id: string, patch: Obj) => {
		world.subs.set(id, { ...need(world.subs, id, 'subscription'), ...patch });
		return {};
	});
	mocks.invoicesRetrieve.mockImplementation(async (id: string) => need(world.invoices, id, 'invoice'));
	mocks.invoicesList.mockImplementation(async ({ subscription }: Obj) => ({ data: [...world.invoices.values()].filter((i) => i.subscription === subscription).map(({ id }) => ({ id })) }));
	mocks.invoicePaymentsList.mockImplementation(async (params: { invoice?: string; payment?: { payment_intent: string }; status?: string }) => ({
		data: [...world.invoices.values()]
			// Every stored payment is a paid one.
			.filter((i) => i.payment && (params.status === undefined || params.status === 'paid') && (params.invoice ? i.id === params.invoice : (i.payment as Obj).payment_intent === params.payment?.payment_intent))
			.map((i) => ({ invoice: i.id, payment: i.payment }))
	}));
	mocks.refundsCreate.mockImplementation(async (params: Obj, options: { idempotencyKey: string }) => {
		world.refunds.set(options.idempotencyKey, params);
		return { id: `re_${world.refunds.size}`, status: 'succeeded' };
	});
	mocks.pricesRetrieve.mockImplementation(async (id: string) => need(world.prices, id, 'price'));
}

let errorLog: ReturnType<typeof vi.spyOn>;
let infoLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	resetStripe();
	errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
	infoLog = vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Fresh database and Stripe account for one generated case. */
async function fresh(): Promise<void> {
	await wipeTables(TABLES);
	resetStripe();
	errorLog.mockClear();
	infoLog.mockClear();
}
const lines = (log: typeof errorLog) => log.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
const logged = () => lines(errorLog);
const informed = () => lines(infoLog);

const seedOrg = (values: Partial<typeof organizations.$inferInsert> = {}) => testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', ...values });
const orgRow = async (id = 'org-1') => (await testDb().db.select().from(organizations).where(eq(organizations.id, id)).get())!;
const entitlements = () => testDb().db.select().from(stripeLifetimeEntitlements).all();
const periods = () => testDb().db.select().from(stripeSubscriptionPeriods).all();
const ledger = () => testDb().db.select().from(creditTransactions).all();
const receipt = async (eventId: string) => testDb().db.select().from(stripeEvents).where(eq(stripeEvents.eventId, eventId)).get();
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/** Gives org-owned lifetime access: one entitlement holding the first slot. */
async function seedLifetime(sessionId = 'cs_owned', orgId = 'org-1') {
	await testDb().db.insert(stripeLifetimeEntitlements).values({ id: 1, orgId, slot: 1, checkoutSessionId: sessionId });
	await testDb().db.update(stripeLifetimeSlots).set({ activeOrgId: orgId, activeEntitlementId: 1 }).where(eq(stripeLifetimeSlots.slot, 1));
}
async function sellOut() {
	await testDb().db.insert(organizations).values({ id: 'org-other', name: 'Other' });
	await testDb().db.update(stripeLifetimeSlots).set({ activeOrgId: 'org-other' });
}

const paidCharge = (over: Obj = {}) => ({ id: 'ch_1', disputed: false, amount: 500, amount_refunded: 0, ...over });
function putSession(id: string, over: Obj = {}): Obj {
	const session = {
		id,
		mode: 'payment',
		status: 'complete',
		payment_status: 'paid',
		metadata: { org_id: 'org-1', bundle: 'credits_500' },
		customer: 'cus_1',
		payment_intent: { id: 'pi_1', latest_charge: 'ch_1', payment_method: 'pm_1' },
		...over
	};
	world.sessions.set(id, session);
	return session;
}
const lifetimeSession = (id: string, over: Obj = {}) => putSession(id, { metadata: { org_id: 'org-1', product: 'lifetime' }, ...over });
const hostedSession = (id: string, over: Obj = {}) => putSession(id, { mode: 'subscription', subscription: 'sub_new', metadata: { org_id: 'org-1', product: 'hosted' }, payment_intent: null, ...over });

let eventSeq = 0;
function stripeEvent(type: string, object: Obj, extra: { id?: string; created?: unknown } = {}): never {
	eventSeq += 1;
	return {
		id: extra.id ?? `evt_${eventSeq}`,
		type,
		created: 'created' in extra ? extra.created : Math.floor(Date.now() / 1000),
		data: { object: { object: 'test', ...object } }
	} as never;
}

/** Runs `effect` in place of the first statement `match` accepts; `effect` may run it itself. */
function intercept(match: (sql: string) => boolean, effect: (run: () => Promise<unknown>) => Promise<unknown>): () => void {
	const client = testDb().client;
	const original = client.execute;
	let done = false;
	client.execute = (async (statement: never) => {
		const run = () => original.call(client, statement);
		if (done || !match(statementSql(statement).toLowerCase())) return run();
		done = true;
		return effect(run);
	}) as never;
	return () => {
		client.execute = original;
	};
}
const NO_ROWS = { rows: [], columns: [], columnTypes: [], rowsAffected: 0, lastInsertRowid: undefined };

describe('event inbox', () => {
	test('one live lease per event: only the latest holder can finish it, and a finished event is never leased again', async () => {
		const op = fc.oneof(
			fc.record({ kind: fc.constant('claim' as const), event: fc.nat(1) }),
			fc.record({ kind: fc.constantFrom('mark' as const, 'release' as const), event: fc.nat(1), token: fc.nat(3) }),
			fc.record({ kind: fc.constant('wait' as const), ms: fc.constantFrom(1000, 299_999, 300_000, 300_001) })
		);
		await fc.assert(
			fc.asyncProperty(fc.array(op, { minLength: 3, maxLength: 14 }), async (ops) => {
				await fresh();
				vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1) });
				const model = [0, 1].map(() => ({ done: false, lease: null as string | null, since: 0, tokens: [] as string[] }));
				for (const step of ops) {
					if (step.kind === 'wait') {
						vi.setSystemTime(Date.now() + step.ms);
						continue;
					}
					const state = model[step.event];
					const id = `evt_${step.event}`;
					if (step.kind === 'claim') {
						const event = stripeEvent('customer.updated', { id: 'cus_1' }, { id });
						if (state.done) expect(await claimEvent(event)).toBe(false);
						else if (state.lease && Date.now() - state.since <= 300_000) await expect(claimEvent(event)).rejects.toThrow('already being processed');
						else {
							const token = (await claimEvent(event)) as string;
							expect(token).toBeTruthy();
							expect(state.tokens).not.toContain(token);
							state.tokens.push(token);
							state.lease = token;
							state.since = Date.now();
							expect((await receipt(id))?.processingAttempts).toBe(state.tokens.length);
						}
						continue;
					}
					if (!state.tokens.length) continue;
					const token = state.tokens[step.token % state.tokens.length];
					const holds = !state.done && state.lease === token;
					expect(await (step.kind === 'mark' ? markEventProcessed : releaseEventClaim)(id, token)).toBe(holds);
					if (holds) {
						state.lease = null;
						state.done = step.kind === 'mark';
					}
					if (state.tokens.length) expect(Boolean((await receipt(id))?.processedAt)).toBe(state.done);
				}
				vi.useRealTimers();
			}),
			{ numRuns: 100 }
		);
	});

	test('a failing delivery stays unprocessed until one succeeds, then every redelivery is a no-op; a new event id cannot grant twice', async () => {
		await fc.assert(
			fc.asyncProperty(fc.nat(3), fc.integer({ min: 1, max: 3 }), async (failures, redeliveries) => {
				await fresh();
				await seedOrg();
				putSession('cs_1');
				for (let i = 0; i < failures; i += 1) mocks.customersUpdate.mockRejectedValueOnce(new Error('network blip'));
				const event = stripeEvent('checkout.session.completed', { id: 'cs_1' }, { id: 'evt_same' });
				for (let i = 0; i < failures; i += 1) {
					await expect(handleStripeEvent(event)).rejects.toThrow('could not save payment method');
					expect(await receipt('evt_same')).toMatchObject({ processedAt: null, processingStartedAt: null, processingAttempts: i + 1 });
				}
				expect(await handleStripeEvent(event)).toBe(true);
				expect(await receipt('evt_same')).toMatchObject({ processingAttempts: failures + 1, processedAt: expect.any(String) });
				const reads = mocks.sessionsRetrieve.mock.calls.length;
				for (let i = 0; i < redeliveries; i += 1) expect(await handleStripeEvent(event)).toBe(true);
				expect(mocks.sessionsRetrieve.mock.calls).toHaveLength(reads);
				expect(await handleStripeEvent(stripeEvent('checkout.session.completed', { id: 'cs_1' }))).toBe(true);
				expect(mocks.sessionsRetrieve.mock.calls).toHaveLength(reads + 1);
				expect(await getCredits('org-1')).toBe(500);
				expect((await orgRow()).stripeDefaultPmId).toBe('pm_1');
			}),
			{ numRuns: 100 }
		);
	});

	test('unhandled types report false once and are recorded; dispute funds events are acknowledged for review; objects without ids are refused', async () => {
		await fc.assert(
			fc.asyncProperty(fc.stringMatching(/^[a-z]{3,8}\.[a-z]{3,8}$/), fc.constantFrom('charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated'), async (unknown, funds) => {
				await fresh();
				const event = stripeEvent(`x_${unknown}`, { id: 'obj_1' });
				expect(await handleStripeEvent(event)).toBe(false);
				expect(logged()).toContain(`x_${unknown}`);
				expect(await handleStripeEvent(event)).toBe(true);
				expect(await handleStripeEvent(stripeEvent(funds, { id: 'du_1' }))).toBe(true);
				expect(logged()).toContain('manual review');
				for (const id of [undefined, '', 7]) await expect(handleStripeEvent(stripeEvent(funds, { id }))).rejects.toThrow('no object id');
				expect(await testDb().db.select().from(stripeEvents)).toHaveLength(2);
			}),
			{ numRuns: 100 }
		);
	});
});

describe('checkout fulfillment', () => {
	test('only a paid, well-formed, undisputed, unrefunded checkout grants, exactly once, and the right thing', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					paymentStatus: fc.oneof({ weight: 5, arbitrary: fc.constant('paid') }, { weight: 1, arbitrary: fc.constantFrom('unpaid', 'no_payment_required', 'processing') }),
					hasOrg: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
					noMetadata: fc.oneof({ weight: 8, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
					product: fc.constantFrom(undefined, 'hosted', 'lifetime', 'test', 'bogus'),
					bundle: fc.constantFrom(undefined, 'credits_100', 'credits_500', 'credits_2000', 'credits_999'),
					mode: fc.constantFrom('payment', 'subscription', 'setup'),
					charge: fc.constantFrom('id', 'healthy', 'partial', 'disputed', 'refunded'),
					lifetimeOrg: fc.boolean(),
					upgradeAfter: fc.boolean()
				}),
				async (c) => {
					await fresh();
					await seedOrg({ plan: c.lifetimeOrg ? 'lifetime' : 'free' });
					const charge = { id: 'ch_1', healthy: paidCharge(), partial: paidCharge({ amount_refunded: 499 }), disputed: paidCharge({ disputed: true }), refunded: paidCharge({ amount_refunded: 500 }) };
					world.subs.set('sub_1', { id: 'sub_1', status: 'active', default_payment_method: null });
					putSession('cs_1', {
						payment_status: c.paymentStatus,
						mode: c.mode,
						subscription: c.mode === 'subscription' ? 'sub_1' : null,
						metadata: c.noMetadata ? null : { ...(c.hasOrg ? { org_id: 'org-1' } : {}), ...(c.product ? { product: c.product } : {}), ...(c.bundle ? { bundle: c.bundle } : {}) },
						payment_intent: c.mode === 'payment' ? { id: 'pi_1', payment_method: 'pm_1', latest_charge: c.charge === 'id' ? 'ch_1' : charge[c.charge] } : null
					});
					const hasCharge = c.mode === 'payment';
					const catalog: Record<string, number> = { credits_100: 100, credits_500: 500, credits_2000: 2000 };
					const shape = c.product === undefined ? c.bundle !== undefined : c.bundle === undefined && c.product !== 'bogus';
					let grant: { credits: number } | 'hosted' | 'lifetime' | null = null;
					let refused: 'rejected' | 'refunded' = 'rejected';
					if (c.paymentStatus !== 'paid' || !c.hasOrg || c.noMetadata || !shape) grant = null;
					else if (hasCharge && c.charge === 'disputed') grant = null;
					else if (hasCharge && c.charge === 'refunded') refused = 'refunded';
					else if (c.product === 'hosted') grant = c.mode === 'subscription' ? 'hosted' : null;
					else if (c.product === 'lifetime') grant = c.mode === 'payment' ? 'lifetime' : null;
					else if (c.product === 'test') grant = c.mode === 'setup' ? null : { credits: 1 };
					else grant = catalog[c.bundle!] ? { credits: catalog[c.bundle!] } : null;
					// A lifetime org cannot hold credits, and a second lifetime or hosted purchase on it is returned.
					const ungrantable = grant !== null && c.lifetimeOrg && typeof grant === 'object';
					if (!(grant === 'hosted' && c.lifetimeOrg)) {
						if (ungrantable && !hasCharge) {
							await expect(fulfillCheckout('cs_1')).rejects.toThrow('no payment intent');
							expect(await ledger()).toEqual([]);
						} else {
							const verdict = await fulfillCheckout('cs_1');
							if (ungrantable) {
								expect(verdict).toBe('refunded');
								expect(world.refunds.get('refund:ungrantable:cs_1')).toEqual({ payment_intent: 'pi_1', metadata: { reason: 'ungrantable', org_id: 'org-1', checkout_session_id: 'cs_1' } });
								expect(await ledger()).toEqual([]);
							} else {
								if (grant === null) {
									expect(verdict).toBe(refused);
									expect(await ledger()).toEqual([]);
									expect(await entitlements()).toEqual([]);
									expect((await orgRow()).stripeSubscriptionId).toBeNull();
									expect(world.refunds.size).toBe(0);
									expect(mocks.customersUpdate).not.toHaveBeenCalled();
									if (c.paymentStatus === 'paid' && (!c.hasOrg || c.noMetadata)) expect(logged()).toContain('cs_1');
									if (c.paymentStatus === 'paid' && c.hasOrg && !c.noMetadata && shape && !(hasCharge && (c.charge === 'disputed' || c.charge === 'refunded')) && c.product === undefined && c.bundle === 'credits_999') expect(logged()).toContain(c.bundle);
								} else {
									expect(verdict).toBe('granted');
									if (c.upgradeAfter && typeof grant === 'object') await testDb().db.update(organizations).set({ plan: 'lifetime' });
									expect(await fulfillCheckout('cs_1')).toBe('already');
									expect(world.refunds.size).toBe(0);
									const org = await orgRow();
									if (grant === 'hosted') {
										expect(org.stripeSubscriptionId).toBe('sub_1');
										expect(org.plan).toBe('free');
										expect(await periods()).toEqual([]);
										expect(await ledger()).toEqual([]);
									} else if (grant === 'lifetime') {
										expect(org.plan).toBe('lifetime');
										expect(await entitlements()).toMatchObject([{ status: 'active', paymentIntentId: 'pi_1', chargeId: 'ch_1' }]);
									} else {
										expect(await getCredits('org-1')).toBe(grant.credits);
										expect(await ledger()).toMatchObject([{ delta: grant.credits, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', ...(hasCharge ? { paymentIntentId: 'pi_1', chargeId: 'ch_1' } : {}) }]);
										expect(org.stripeSubscriptionId).toBeNull();
									}
								}
							}
						}
					}
				}
			),
			{ numRuns: 250 }
		);
	});

	test('the paid card is saved through any number of failed saves, and a different card turns automatic top-up off', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					prior: fc.constantFrom(null, 'pm_old', 'pm_new'),
					enabled: fc.constantFrom(null, 0, 1),
					expanded: fc.boolean(),
					customer: fc.constantFrom('string', 'object', 'none'),
					hasCard: fc.boolean(),
					failures: fc.nat(2),
					failAt: fc.constantFrom('attach', 'update')
				}),
				async (c) => {
					await fresh();
					await seedOrg({ stripeDefaultPmId: c.prior, autoTopupEnabled: c.enabled, autoTopupState: 'idle' });
					putSession('cs_1', {
						customer: c.customer === 'none' ? null : c.customer === 'object' ? { id: 'cus_1' } : 'cus_1',
						payment_intent: { id: 'pi_1', latest_charge: 'ch_1', payment_method: !c.hasCard ? null : c.expanded ? { id: 'pm_new' } : 'pm_new' }
					});
					const saves = c.hasCard && c.customer !== 'none';
					const fails = saves && (c.failAt === 'update' || c.expanded) ? c.failures : 0;
					const failing = c.failAt === 'update' ? mocks.customersUpdate : mocks.paymentMethodsAttach;
					for (let i = 0; i < fails; i += 1) failing.mockRejectedValueOnce(new Error('network blip'));
					for (let i = 0; i < fails; i += 1) {
						await expect(fulfillCheckout('cs_1')).rejects.toThrow('could not save payment method');
						expect((await orgRow()).stripeDefaultPmId).toBe(c.prior);
						expect(await getCredits('org-1')).toBe(500);
					}
					expect(await fulfillCheckout('cs_1')).toBe(fails ? 'already' : 'granted');
					expect(await getCredits('org-1')).toBe(500);
					const org = await orgRow();
					if (!saves) {
						expect(org.stripeDefaultPmId).toBe(c.prior);
						expect(mocks.customersUpdate).not.toHaveBeenCalled();
					} else {
						expect(org).toMatchObject({ stripeDefaultPmId: 'pm_new', stripeCustomerId: 'cus_1' });
						expect(mocks.customersUpdate).toHaveBeenLastCalledWith('cus_1', { invoice_settings: { default_payment_method: 'pm_new' } });
						if (c.expanded) expect(mocks.paymentMethodsAttach).toHaveBeenLastCalledWith('pm_new', { customer: 'cus_1' });
						else expect(mocks.paymentMethodsAttach).not.toHaveBeenCalled();
						const cardChanged = c.enabled === 1 && c.prior === 'pm_old';
						expect(org.autoTopupEnabled).toBe(cardChanged ? 0 : c.enabled);
						expect(org.autoTopupState).toBe(cardChanged ? 'disabled' : 'idle');
					}
				}
			),
			{ numRuns: 100 }
		);
	});

	test('a recurring test product grants one credit, cancels its subscription once, keeps its card and is never tracked', async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom(...RUNNING, 'canceled'), fc.constantFrom(null, 'string', 'object'), async (status, card) => {
				await fresh();
				await seedOrg();
				world.subs.set('sub_t', { id: 'sub_t', status, default_payment_method: card === 'object' ? { id: 'pm_t' } : card && 'pm_t' });
				putSession('cs_t', { mode: 'subscription', subscription: 'sub_t', payment_intent: null, metadata: { org_id: 'org-1', product: 'test' } });
				expect(await fulfillCheckout('cs_t')).toBe('granted');
				expect(await fulfillCheckout('cs_t')).toBe('already');
				expect(await getCredits('org-1')).toBe(1);
				expect(mocks.subscriptionsCancel).toHaveBeenCalledTimes(status === 'canceled' ? 0 : 1);
				const org = await orgRow();
				expect(org.stripeSubscriptionId).toBeNull();
				expect(org.stripeDefaultPmId).toBe(card ? 'pm_t' : null);
				expect(logged().includes('saved no default payment method')).toBe(!card);
			}),
			{ numRuns: 100 }
		);
	});

	test('an ungrantable payment is reported refunded only when Stripe holds or returned the money; otherwise the delivery retries under one key', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					status: fc.constantFrom('succeeded', 'pending', 'requires_action', 'failed', 'canceled', null),
					refundId: fc.constantFrom('re_1', 're_1', 're_1', '', '  ', 123, undefined),
					outage: fc.boolean(),
					intent: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
					alreadyRefunded: fc.boolean(),
					why: fc.constantFrom('sold out', 'duplicate lifetime', 'unmetered')
				}),
				async (c) => {
					await fresh();
					await seedOrg({ plan: c.why === 'sold out' ? 'free' : 'lifetime' });
					if (c.why === 'sold out') await sellOut();
					if (c.why === 'duplicate lifetime') await seedLifetime();
					const intent = c.intent ? { id: 'pi_1', latest_charge: c.alreadyRefunded ? { id: 'ch_1', refunded: true } : 'ch_1' } : null;
					putSession('cs_1', { payment_intent: intent, metadata: c.why === 'unmetered' ? { org_id: 'org-1', bundle: 'credits_500' } : { org_id: 'org-1', product: 'lifetime' } });
					if (c.outage) mocks.refundsCreate.mockRejectedValueOnce(new Error('rate limited'));
					else mocks.refundsCreate.mockResolvedValueOnce({ id: c.refundId, status: c.status });
					const skip = c.intent && c.alreadyRefunded;
					const accepted = !c.outage && c.refundId === 're_1' && ['succeeded', 'pending', 'requires_action'].includes(c.status as string);
					if (!c.intent) {
						await expect(fulfillCheckout('cs_1')).rejects.toThrow('no payment intent');
						expect(mocks.refundsCreate).not.toHaveBeenCalled();
						expect(logged()).toContain('MANUAL REFUND REQUIRED');
					} else if (skip) {
						expect(await fulfillCheckout('cs_1')).toBe('refunded');
						expect(mocks.refundsCreate).not.toHaveBeenCalled();
					} else if (accepted) {
						expect(await fulfillCheckout('cs_1')).toBe('refunded');
					} else {
						await expect(fulfillCheckout('cs_1')).rejects.toThrow(c.outage ? 'rate limited' : 'MANUAL REFUND REQUIRED');
						expect(logged()).toContain('MANUAL REFUND REQUIRED');
						expect(await fulfillCheckout('cs_1')).toBe('refunded');
						const [first, second] = mocks.refundsCreate.mock.calls;
						expect(second).toEqual(first);
						expect(first[1]).toEqual({ idempotencyKey: 'refund:ungrantable:cs_1' });
					}
					expect(await ledger()).toEqual([]);
					expect(await entitlements()).toHaveLength(c.why === 'duplicate lifetime' ? 1 : 0);
				}
			),
			{ numRuns: 120 }
		);
	});
});

describe('lifetime checkout', () => {
	const END = 1_802_678_400;
	const hosted = fc.option(
		fc.record({
			status: fc.constantFrom(...STATUSES, 'missing'),
			cached: fc.constantFrom(null, ...STATUSES),
			flag: fc.boolean(),
			cancelAt: fc.constantFrom(null, END - 60, END, END + 60),
			periodOnItems: fc.boolean()
		}),
		{ nil: null }
	);

	test('it grants only when nothing else is billing, no lifetime exists and a slot is free; otherwise the money goes back', async () => {
		await fc.assert(
			fc.asyncProperty(hosted, fc.constantFrom('free', 'owned', 'sold out', 'refund queued'), fc.integer({ min: 1, max: 3 }), async (sub, slots, deliveries) => {
				await fresh();
				await seedOrg(sub ? { stripeSubscriptionId: 'sub_1', stripeSubscriptionStatus: sub.cached } : {});
				if (sub && sub.status !== 'missing') {
					const period = sub.periodOnItems ? { items: { data: [{ current_period_end: END }] } } : { current_period_end: END };
					world.subs.set('sub_1', { id: 'sub_1', status: sub.status, cancel_at_period_end: sub.flag, cancel_at: sub.cancelAt, ...period });
				}
				if (slots === 'owned') await seedLifetime();
				if (slots === 'sold out') await sellOut();
				if (slots === 'refund queued') await testDb().db.insert(stripePendingReversals).values({ chargeId: 'ch_1', reason: 'refund' });
				lifetimeSession('cs_1');
				const winding = sub !== null && (sub.cancelAt === null ? sub.flag : sub.flag || sub.cancelAt <= END);
				const billing = sub !== null && BILLING.includes(sub.status) && !winding;
				const expected = billing || slots === 'owned' || slots === 'sold out' ? 'refunded' : slots === 'refund queued' ? 'rejected' : 'granted';
				expect(await fulfillCheckout('cs_1')).toBe(expected);
				if (slots === 'owned') expect(claimLifetimeSlot).not.toHaveBeenCalled();
				for (let i = 1; i < deliveries; i += 1) expect(await fulfillCheckout('cs_1')).toBe(expected === 'refunded' ? 'refunded' : 'already');
				expect([...world.refunds.keys()]).toEqual(expected === 'refunded' ? ['refund:ungrantable:cs_1'] : []);
				expect((await entitlements()).filter((row) => row.status === 'active' && row.checkoutSessionId === 'cs_1')).toHaveLength(expected === 'granted' ? 1 : 0);
				// A slot lost to a queued refund falls back to the plan the stored subscription still pays for.
				const fallback = expected === 'rejected' && sub && BILLING.includes(sub.cached as string) ? 'hosted' : 'free';
				expect((await orgRow()).plan).toBe(expected === 'granted' ? 'lifetime' : fallback);
				if (expected === 'rejected') expect(logged()).toContain('PAID but claimed no slot');
			}),
			{ numRuns: 150 }
		);
	});

	test('a malformed live subscription fails the delivery instead of deciding', async () => {
		const malformed = fc.constantFrom<Obj>(
			{ status: '' },
			{ status: 7 },
			{ status: 'active', cancel_at_period_end: 'yes' },
			{ status: 'active', cancel_at_period_end: false, cancel_at: 'soon' },
			{ status: 'active', cancel_at_period_end: false, cancel_at: -1 },
			{ status: 'active', cancel_at_period_end: false, cancel_at: 0 },
			{ status: 'active', cancel_at_period_end: false, cancel_at: 1.5 },
			{ status: 'active', cancel_at_period_end: false, cancel_at: END },
			{ status: 'active', cancel_at_period_end: false, cancel_at: END, current_period_end: -5 },
			{ status: 'active', cancel_at_period_end: false, cancel_at: END, items: { data: [] } },
			{ status: 'active', cancel_at_period_end: false, cancel_at: END, items: { data: 'x' } }
		);
		await fc.assert(
			fc.asyncProperty(malformed, async (live) => {
				await fresh();
				await seedOrg({ stripeSubscriptionId: 'sub_1' });
				world.subs.set('sub_1', { id: 'sub_1', ...live });
				lifetimeSession('cs_1');
				await expect(fulfillCheckout('cs_1')).rejects.toThrow(/sub_1|cs_1/);
				expect(await entitlements()).toEqual([]);
				expect(world.refunds.size).toBe(0);
			}),
			{ numRuns: 100 }
		);
	});

	test('a concurrent winner is never refunded: its own delivery reads success, any other checkout is returned', async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom('session read', 'org read', 'claim', 'claim without winner'), fc.boolean(), async (at, sameSession) => {
				await fresh();
				await seedOrg();
				lifetimeSession('cs_1');
				const winner = sameSession ? 'cs_1' : 'cs_other';
				let reads = 0;
				let restore = () => {};
				if (at === 'session read') {
					restore = intercept(
						(sql) => sql.includes('from "stripe_lifetime_entitlements"') && sql.includes('"checkout_session_id" = ?'),
						async () => {
							await seedLifetime(winner);
							return NO_ROWS;
						}
					);
				} else if (at === 'org read') {
					const client = testDb().client;
					const original = client.execute;
					client.execute = (async (statement: never) => {
						if (reads < 2 && /^select[\s\S]*from "stripe_lifetime_entitlements"/i.test(statementSql(statement))) {
							reads += 1;
							if (reads === 2) await seedLifetime(winner);
							return NO_ROWS;
						}
						return original.call(client, statement);
					}) as never;
					restore = () => {
						client.execute = original;
					};
				} else {
					vi.mocked(claimLifetimeSlot).mockImplementationOnce(async () => {
						if (at === 'claim') await seedLifetime(winner);
						throw new Error('UNIQUE constraint failed: stripe_lifetime_entitlements_active_org_idx');
					});
				}
				try {
					if (at === 'claim without winner') {
						await expect(fulfillCheckout('cs_1')).rejects.toThrow('UNIQUE constraint');
						expect(world.refunds.size).toBe(0);
					} else {
						const verdict = await fulfillCheckout('cs_1');
						if (sameSession) expect(['granted', 'already']).toContain(verdict);
						else expect(verdict).toBe('refunded');
						expect(world.refunds.size).toBe(sameSession ? 0 : 1);
						expect(await entitlements()).toHaveLength(1);
					}
				} finally {
					restore();
				}
			}),
			{ numRuns: 100 }
		);
	});
});

describe('one hosted subscription per org', () => {
	test('a paid hosted checkout either becomes the tracked subscription or is canceled and returned', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					stored: fc.constantFrom(null, 'sub_new', 'sub_old'),
					oldStatus: fc.constantFrom(...STATUSES, 'missing', 'quixotic'),
					lifetime: fc.boolean(),
					customer: fc.constantFrom(null, 'cus_1', 'cus_other'),
					race: fc.boolean(),
					card: fc.constantFrom(null, 'string', 'object'),
					cardSyncFails: fc.boolean()
				}),
				async (c) => {
					await fresh();
					await seedOrg({ stripeSubscriptionId: c.stored, stripeCustomerId: c.customer });
					if (c.lifetime) await seedLifetime();
					if (c.oldStatus !== 'missing') world.subs.set('sub_old', { id: 'sub_old', status: c.oldStatus });
					world.subs.set('sub_new', { id: 'sub_new', status: 'active', latest_invoice: 'in_new', default_payment_method: c.card === 'object' ? { id: 'pm_s' } : c.card && 'pm_s' });
					world.invoices.set('in_new', { id: 'in_new', subscription: 'sub_new', payment: { payment_intent: 'pi_new' } });
					hostedSession('cs_h');
					if (c.cardSyncFails) {
						const retrieve = mocks.subscriptionsRetrieve.getMockImplementation()!;
						mocks.subscriptionsRetrieve.mockImplementation(async (id: string, options?: Obj) => {
							if (options?.expand) throw new Error('card lookup down');
							return retrieve(id);
						});
					}
					const restore = c.race
						? intercept(
								(sql) => sql.startsWith('update "organizations"') && sql.includes('"stripe_subscription_id" ='),
								async (run) => {
									await testDb().client.execute("UPDATE organizations SET stripe_subscription_id = 'sub_winner'");
									return run();
								}
							)
						: () => {};
					const duplicate = !c.lifetime && c.stored === 'sub_old';
					try {
						if (duplicate && c.oldStatus === 'quixotic') {
							await expect(fulfillCheckout('cs_h')).rejects.toThrow('unknown status');
							expect(world.refunds.size).toBe(0);
						} else {
							const verdict = await fulfillCheckout('cs_h');
							const oldLive = duplicate && RUNNING.includes(c.oldStatus);
							const expected = c.lifetime || oldLive ? 'refunded' : c.customer === 'cus_other' ? 'rejected' : c.stored === 'sub_new' ? 'already' : c.race ? 'refunded' : 'granted';
							expect(verdict).toBe(expected);
							const org = await orgRow();
							expect(await periods()).toEqual([]);
							if (expected === 'refunded') {
								expect(world.subs.get('sub_new')?.status).toBe('canceled');
								expect([...world.refunds.keys()]).toEqual(['refund:ungrantable:subscription:sub_new:payment:pi_new']);
								expect([...world.refunds.values()]).toMatchObject([{ metadata: { org_id: 'org-1', checkout_session_id: 'cs_h' } }]);
								expect(org.stripeSubscriptionId).toBe(c.race && !c.lifetime && !oldLive ? 'sub_winner' : c.stored);
							} else {
								expect(world.refunds.size).toBe(0);
								expect(world.subs.get('sub_new')?.status).toBe('active');
								if (expected === 'granted') {
									expect(org).toMatchObject({ stripeSubscriptionId: 'sub_new', stripeCustomerId: 'cus_1', stripeDefaultPmId: c.card && !c.cardSyncFails ? 'pm_s' : null });
									expect(mocks.subscriptionsRetrieve).toHaveBeenCalledWith('sub_new', { expand: ['default_payment_method'] });
									expect(logged().includes('subscription card sync')).toBe(c.cardSyncFails);
									if (c.card && !c.cardSyncFails) expect(informed()).toContain('pm_s');
								} else {
									expect(org.stripeSubscriptionId).toBe(c.stored);
								}
							}
						}
					} finally {
						restore();
					}
				}
			),
			{ numRuns: 250 }
		);
	});

	test('a second live subscription seen by webhook is canceled and every unused payment returned, whatever is retried or already dead', async () => {
		const invoice = fc.record({ honored: fc.boolean(), refs: fc.constantFrom('intent', 'intent', 'charge', 'none') });
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					type: fc.constantFrom('invoice.paid', 'invoice.payment_failed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'),
					tracked: fc.constantFrom('active', 'active', 'trialing', 'past_due', 'paused', 'incomplete', 'unpaid', 'canceled', 'incomplete_expired', 'missing', 'quixotic'),
					dup: fc.constantFrom('active', 'active', 'paused', 'canceled', 'incomplete_expired', 'missing', 'quixotic'),
					payload: fc.constantFrom('active', 'past_due', 'canceled'),
					invoices: fc.array(invoice, { minLength: 1, maxLength: 3 })
				}),
				async (c) => {
					await fresh();
					await seedOrg({ stripeSubscriptionId: 'sub_main', stripeCustomerId: 'cus_1', stripeSubscriptionStatus: 'active' });
					if (c.tracked !== 'missing') world.subs.set('sub_main', { id: 'sub_main', status: c.tracked });
					const last = `in_${c.invoices.length - 1}`;
					if (c.dup !== 'missing') world.subs.set('sub_dup', { id: 'sub_dup', status: c.dup, latest_invoice: last });
					for (const [i, item] of c.invoices.entries()) {
						const payment = item.refs === 'intent' ? { payment_intent: `pi_${i}` } : item.refs === 'charge' ? { charge: `ch_${i}` } : null;
						world.invoices.set(`in_${i}`, { id: `in_${i}`, subscription: 'sub_dup', payment });
						if (item.honored) await testDb().db.insert(stripeSubscriptionPeriods).values({ orgId: 'org-1', subscriptionId: 'sub_dup', invoiceId: `in_${i}`, periodKey: `p${i}`, periodStart: iso(1_700_000_000 + i), periodEnd: iso(1_702_000_000), includedCredits: 100 });
					}
					const before = await periods();
					const isSub = c.type.startsWith('customer.');
					const object = isSub
						? { id: 'sub_dup', customer: 'cus_1', status: c.payload, current_period_start: 1_800_000_000, current_period_end: 1_802_678_400, cancel_at_period_end: false }
						: { id: last, customer: 'cus_1', parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_dup' } }, lines: { data: [{ subscription: 'sub_dup', period: { start: 1_800_000_000, end: 1_802_678_400 } }] } };
					const run = () => handleStripeEvent(stripeEvent(c.type, object, { id: 'evt_dup', created: 500 }));
					const superseded = RUNNING.includes(c.tracked);
					if (c.tracked === 'quixotic') {
						await expect(run()).rejects.toThrow('unknown status');
						expect(mocks.subscriptionsCancel).not.toHaveBeenCalled();
					} else {
						if (superseded) {
							if (isSub && c.payload === 'canceled') {
								expect(await run()).toBe(true);
								expect(mocks.subscriptionsCancel).not.toHaveBeenCalled();
								expect(world.refunds.size).toBe(0);
							} else {
								const gone = c.dup === 'missing';
								const known = isSub || c.type === 'invoice.payment_failed' ? (gone ? null : last) : last;
								const ids = new Set<string>(known ? [known] : []);
								if (!gone) for (const i of c.invoices.keys()) ids.add(`in_${i}`);
								const open = [...ids].map((id) => Number(id.slice(3))).filter((i) => !c.invoices[i].honored);
								const refunds = open.filter((i) => c.invoices[i].refs === 'intent').map((i) => `refund:ungrantable:subscription:sub_dup:payment:pi_${i}`);
								const chargeOnly = open.some((i) => c.invoices[i].refs === 'charge');
								const honored = [...ids].some((id) => c.invoices[Number(id.slice(3))].honored);
								const manual = chargeOnly || (c.type === 'invoice.paid' && !refunds.length && !honored);
								if (c.dup === 'quixotic') {
									await expect(run()).rejects.toThrow('unknown status');
									expect(mocks.subscriptionsCancel).not.toHaveBeenCalled();
									expect(world.refunds.size).toBe(0);
								} else {
									if (manual) {
										await expect(run()).rejects.toThrow('MANUAL REFUND REQUIRED');
										expect(logged()).toContain('MANUAL REFUND REQUIRED');
										expect((await receipt('evt_dup'))?.processedAt).toBeNull();
									} else {
										expect(await run()).toBe(true);
										expect(await run()).toBe(true);
									}
									expect([...world.refunds.keys()].sort()).toEqual(refunds.sort());
									for (const params of world.refunds.values()) expect(params).toMatchObject({ metadata: { reason: 'ungrantable', org_id: 'org-1' } });
									expect(mocks.subscriptionsCancel).toHaveBeenCalledTimes(c.dup === 'active' || c.dup === 'paused' ? 1 : 0);
									expect(world.subs.get('sub_dup')?.status).toBe(gone ? undefined : c.dup === 'incomplete_expired' ? c.dup : 'canceled');
									expect(await orgRow()).toMatchObject({ stripeSubscriptionId: 'sub_main', stripeSubscriptionStatus: 'active', plan: 'free' });
									expect(await periods()).toEqual(before);
								}
							}
						}
					}
				}
			),
			{ numRuns: 300 }
		);
	});

	test('once the tracked subscription is dead the next one takes its place without any cancel', async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom('canceled', 'incomplete_expired', 'missing'), fc.constantFrom('invoice.paid', 'customer.subscription.created'), async (tracked, type) => {
				await fresh();
				await seedOrg({ stripeSubscriptionId: 'sub_old', stripeCustomerId: 'cus_1' });
				if (tracked !== 'missing') world.subs.set('sub_old', { id: 'sub_old', status: tracked });
				const period = { start: 1_800_000_000, end: 1_802_678_400 };
				const object =
					type === 'invoice.paid'
						? { id: 'in_1', customer: 'cus_1', subscription: 'sub_new', payment_intent: 'pi_1', parent: { type: 'subscription_details', subscription_details: { metadata: { included_credits: '10' } } }, lines: { data: [{ subscription: 'sub_new', period }] } }
						: { id: 'sub_new', customer: 'cus_1', status: 'active', current_period_start: period.start, current_period_end: period.end, cancel_at_period_end: false };
				expect(await handleStripeEvent(stripeEvent(type, object))).toBe(true);
				expect(await orgRow()).toMatchObject({ stripeSubscriptionId: 'sub_new', stripeSubscriptionStatus: 'active', plan: 'hosted' });
				expect(mocks.subscriptionsCancel).not.toHaveBeenCalled();
			}),
			{ numRuns: 100 }
		);
	});
});

describe('subscription invoices', () => {
	const invoiceShape = fc.record({
		subscriptionOn: fc.constantFrom('field', 'parent'),
		parent: fc.constantFrom('subscription', 'subscription', 'absent', 'unrelated'),
		lineOn: fc.constantFrom('field', 'parent'),
		noise: fc.shuffledSubarray(['proration', 'parent proration', 'other subscription', 'malformed']),
		allowance: fc.constantFrom('subscription', 'price', 'expanded price'),
		credits: fc.integer({ min: 1, max: 100_000 }),
		refsOn: fc.constantFrom('payments', 'legacy', 'api'),
		refs: fc.constantFrom('intent', 'charge', 'both'),
		start: fc.integer({ min: 1_700_000_000, max: 1_900_000_000 }),
		length: fc.integer({ min: 1, max: 3_000_000 })
	});

	function buildInvoice(c: typeof invoiceShape extends fc.Arbitrary<infer T> ? T : never): Obj {
		const period = { start: c.start, end: c.start + c.length };
		const other = { start: 1_600_000_000, end: 1_600_000_100 };
		const pricing = { type: 'price_details', price_details: { price: c.allowance === 'expanded price' ? { id: 'price_1' } : 'price_1' } };
		const own = (sub: string, proration: boolean) => (c.lineOn === 'field' ? { subscription: sub, proration } : { parent: { type: 'subscription_item_details', subscription_item_details: { subscription: sub, proration } } });
		const noise: Record<string, unknown> = {
			proration: { subscription: 'sub_1', proration: true, period: other, pricing },
			'parent proration': { parent: { type: 'subscription_item_details', subscription_item_details: { subscription: 'sub_1', proration: true } }, period: other, pricing },
			'other subscription': { subscription: 'sub_other', period: other, pricing },
			malformed: null
		};
		const payment = { ...(c.refs !== 'charge' ? { payment_intent: 'pi_1' } : {}), ...(c.refs !== 'intent' ? { charge: 'ch_1' } : {}) };
		world.invoices.set('in_1', { id: 'in_1', subscription: 'sub_1', payment: c.refsOn === 'api' ? payment : null });
		world.prices.set('price_1', { id: 'price_1', metadata: { included_credits: String(c.credits) } });
		return {
			id: 'in_1',
			customer: 'cus_1',
			...(c.subscriptionOn === 'field' ? { subscription: 'sub_1' } : {}),
			parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1', metadata: c.allowance === 'subscription' ? { included_credits: String(c.credits) } : { product: 'hosted' } } },
			// Only an invoice that names its subscription itself can do without the parent.
			...(c.subscriptionOn === 'field' && c.parent !== 'subscription' ? { parent: c.parent === 'absent' ? null : { type: 'quote_details' } } : {}),
			...(c.refsOn === 'payments' ? { payments: { data: [null, { payment: { type: 'payment_record' } }, { payment }] }, payment_intent: 'pi_legacy' } : {}),
			...(c.refsOn === 'legacy' ? payment : {}),
			lines: { data: [...c.noise.map((kind) => noise[kind]), { ...own('sub_1', false), period, pricing }] }
		};
	}

	test('a paid invoice grants exactly the declared allowance for its own billing line, once, with its payment reference', async () => {
		await fc.assert(
			fc.asyncProperty(invoiceShape, async (c) => {
				await fresh();
				await seedOrg({ stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1' });
				const parentless = c.subscriptionOn === 'field' && c.parent !== 'subscription';
				const allowance = parentless && c.allowance === 'subscription' ? 'price' : c.allowance;
				const invoice = buildInvoice({ ...c, allowance });
				// The tracked subscription's invoice needs no subscription lookup.
				mocks.subscriptionsRetrieve.mockRejectedValue(new Error('Stripe is down'));
				expect(await handleStripeEvent(stripeEvent('invoice.paid', invoice))).toBe(true);
				expect(await handleStripeEvent(stripeEvent('invoice.paid', invoice))).toBe(true);
				expect(await periods()).toMatchObject([
					{
						invoiceId: 'in_1',
						subscriptionId: 'sub_1',
						includedCredits: c.credits,
						paymentIntentId: c.refs !== 'charge' ? 'pi_1' : null,
						chargeId: c.refs !== 'intent' ? 'ch_1' : null,
						periodStart: iso(c.start),
						periodEnd: iso(c.start + c.length),
						status: 'paid'
					}
				]);
				expect((await orgRow()).plan).toBe('hosted');
				expect(mocks.pricesRetrieve.mock.calls.length > 0).toBe(allowance !== 'subscription');
			}),
			{ numRuns: 100 }
		);
	});

	test('anything unreadable in a paid invoice fails the delivery and grants nothing', async () => {
		const badNumber = fc.constantFrom(0, -1, 1.5, '1800000000', null);
		const defect = fc.oneof(
			fc.constant({ name: 'no subscription', error: 'missing invoice or subscription' }),
			fc.constant({ name: 'no lines', error: 'no line items' }),
			fc.constant({ name: 'lines malformed', error: 'malformed object' }),
			fc.constant({ name: 'no matching line', error: 'no matching non-proration subscription line' }),
			fc.record({ name: fc.constant('start'), value: badNumber, error: fc.constant('period.start') }),
			fc.record({ name: fc.constant('end'), value: badNumber, error: fc.constant('period.end') }),
			fc.record({ name: fc.constant('payments'), value: fc.constantFrom<unknown>('text', { data: 'x' }, [1]), error: fc.constant('malformed') }),
			fc.constant({ name: 'no reference', error: 'no usable payment reference' }),
			fc.constant({ name: 'no price', error: 'no price id' }),
			fc.constant({ name: 'no price metadata', error: 'price_1' }),
			fc.record({ name: fc.constant('price metadata'), value: fc.constantFrom('9OO', '0', '-1', '1.5', ''), error: fc.constant('price_1') }),
			fc.record({ name: fc.constant('subscription metadata'), value: fc.constantFrom('9OO', '0', '-1', '1.5'), error: fc.constant('sub_1') }),
			fc.constant({ name: 'price outage', error: 'No such price' })
		);
		await fc.assert(
			fc.asyncProperty(invoiceShape, defect, async (c, broken) => {
				await fresh();
				await seedOrg({ stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1' });
				const needsPrice = ['no price', 'no price metadata', 'price metadata', 'price outage'].includes(broken.name);
				const invoice = buildInvoice({ ...c, parent: 'subscription', allowance: needsPrice ? 'price' : c.allowance, refsOn: broken.name === 'no reference' ? 'api' : c.refsOn });
				const lines = invoice.lines as { data: (Obj | null)[] };
				const line = lines.data.at(-1)!;
				const value = 'value' in broken ? broken.value : undefined;
				if (broken.name === 'no subscription') {
					delete invoice.subscription;
					delete invoice.parent;
				}
				if (broken.name === 'no lines') lines.data = [];
				if (broken.name === 'lines malformed') invoice.lines = 'x';
				if (broken.name === 'no matching line') lines.data = lines.data.slice(0, -1).concat({ subscription: 'sub_other', period: line.period as Obj });
				if (broken.name === 'start') line.period = { ...(line.period as Obj), start: value };
				if (broken.name === 'end') line.period = { ...(line.period as Obj), end: value };
				if (broken.name === 'payments') invoice.payments = value;
				if (broken.name === 'no reference') world.invoices.set('in_1', { id: 'in_1', payment: null });
				if (broken.name === 'no price') delete line.pricing;
				if (broken.name === 'no price metadata') world.prices.set('price_1', { id: 'price_1', metadata: {} });
				if (broken.name === 'price metadata') world.prices.set('price_1', { id: 'price_1', metadata: { included_credits: value } });
				if (broken.name === 'subscription metadata') (invoice.parent as { subscription_details: Obj }).subscription_details.metadata = { included_credits: value };
				if (broken.name === 'price outage') world.prices.clear();
				const event = stripeEvent('invoice.paid', invoice, { id: 'evt_bad' });
				await expect(handleStripeEvent(event)).rejects.toThrow(broken.error);
				expect(await periods()).toEqual([]);
				expect((await receipt('evt_bad'))?.processedAt).toBeNull();
			}),
			{ numRuns: 120 }
		);
	});

	test('invoices and subscription events for no known org are acknowledged and change nothing', async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom('invoice.paid', 'invoice.payment_failed', 'customer.subscription.updated', 'customer.updated'), async (type) => {
				await fresh();
				await seedOrg({ stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1' });
				const before = await orgRow();
				const object = { id: 'x_1', customer: 'cus_2', subscription: 'sub_2', status: 'active', invoice_settings: { default_payment_method: 'pm_9' } };
				expect(await handleStripeEvent(stripeEvent(type, type === 'customer.updated' ? { ...object, id: 'cus_2' } : object))).toBe(true);
				expect(await orgRow()).toEqual(before);
				expect(await periods()).toEqual([]);
			}),
			{ numRuns: 100 }
		);
	});

	test('a failed invoice marks the tracked subscription past due on its stored period, or the invoice period before one is stored', async () => {
		await fc.assert(
			fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), fc.integer({ min: 1_700_000_000, max: 1_900_000_000 }), async (stored, canceling, bySubscription, start) => {
				await fresh();
				const storedPeriod = stored ? { stripeSubscriptionPeriodStart: iso(start - 1000), stripeSubscriptionPeriodEnd: iso(start - 1) } : {};
				await seedOrg({ stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1', stripeSubscriptionCancelAtPeriodEnd: canceling ? 1 : 0, ...storedPeriod });
				const invoice = { id: 'in_1', customer: 'cus_1', ...(bySubscription ? { subscription: 'sub_1' } : {}), lines: { data: [{ subscription: 'sub_1', period: { start, end: start + 500 } }] } };
				// Neither the tracked subscription nor a customer-only invoice needs a subscription lookup.
				mocks.subscriptionsRetrieve.mockRejectedValue(new Error('Stripe is down'));
				if (!bySubscription && !stored) {
					await expect(handleStripeEvent(stripeEvent('invoice.payment_failed', invoice))).rejects.toThrow('no subscription period');
				} else {
					expect(await handleStripeEvent(stripeEvent('invoice.payment_failed', invoice))).toBe(true);
					expect(await orgRow()).toMatchObject({
						stripeSubscriptionStatus: 'past_due',
						stripeSubscriptionPeriodStart: stored ? iso(start - 1000) : iso(start),
						stripeSubscriptionPeriodEnd: stored ? iso(start - 1) : iso(start + 500),
						stripeSubscriptionCancelAtPeriodEnd: canceling ? 1 : 0
					});
				}
			}),
			{ numRuns: 100 }
		);
		await expect(handleStripeEvent(stripeEvent('invoice.payment_failed', { id: 'in_2' }))).rejects.toThrow('missing subscription and customer');
	});

	test('the operator test product never touches the org through its subscription or invoices', async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom('customer.subscription.created', 'customer.subscription.updated', 'invoice.paid', 'invoice.payment_failed'), fc.constantFrom(null, 'sub_main'), async (type, tracked) => {
				await fresh();
				await seedOrg({ stripeSubscriptionId: tracked, stripeCustomerId: 'cus_1' });
				world.subs.set('sub_main', { id: 'sub_main', status: 'active' });
				world.subs.set('sub_t', { id: 'sub_t', status: 'active', metadata: { product: 'test' } });
				const before = await orgRow();
				const object = type.startsWith('customer.')
					? { id: 'sub_t', customer: 'cus_1', status: 'active', metadata: { product: 'test' } }
					: { id: 'in_t', customer: 'cus_1', subscription: 'sub_t', payment_intent: 'pi_t' };
				expect(await handleStripeEvent(stripeEvent(type, object))).toBe(true);
				expect(await orgRow()).toEqual(before);
				expect(await periods()).toEqual([]);
				expect(mocks.subscriptionsCancel).not.toHaveBeenCalled();
			}),
			{ numRuns: 100 }
		);
	});
});

describe('subscription snapshots', () => {
	const END = 1_802_678_400;
	const snapshot = fc.record({
		status: fc.constantFrom(...STATUSES),
		created: fc.integer({ min: 1, max: 3 }),
		letter: fc.constantFrom('a', 'b', 'c'),
		flag: fc.boolean(),
		cancelAt: fc.constantFrom(null, END, END + 60),
		card: fc.constantFrom(null, 'pm_a', 'pm_b'),
		expanded: fc.boolean(),
		onItems: fc.boolean(),
		start: fc.integer({ min: 1_700_000_000, max: 1_800_000_000 })
	});
	const live = fc.record({ status: fc.constantFrom(...RUNNING, 'canceled'), flag: fc.boolean() });

	test('the newest event wins the org row and card; a lifetime org never keeps a renewing subscription', async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(snapshot, { minLength: 1, maxLength: 5 }), fc.boolean(), fc.constantFrom(0, 1), live, async (events, lifetime, enabled, liveState) => {
				await fresh();
				await seedOrg({ stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1', autoTopupEnabled: enabled, autoTopupState: 'idle', plan: lifetime ? 'lifetime' : 'free' });
				if (lifetime) await seedLifetime();
				world.subs.set('sub_1', { id: 'sub_1', status: liveState.status, cancel_at_period_end: liveState.flag, cancel_at: null, current_period_end: END });
				let applied: (typeof events)[number] | null = null;
				let appliedId = '';
				let card: string | null = null;
				let autoOn = enabled;
				let liveScheduled = liveState.flag;
				let updates = 0;
				for (const [i, e] of events.entries()) {
					const id = `evt_${e.letter}${i}`;
					const period = { current_period_start: e.start, current_period_end: END };
					const object = {
						id: 'sub_1',
						customer: 'cus_1',
						status: e.status,
						cancel_at_period_end: e.flag,
						cancel_at: e.cancelAt,
						default_payment_method: e.card && e.expanded ? { id: e.card } : e.card,
						...(e.onItems ? { items: { data: [period] } } : period)
					};
					expect(await handleStripeEvent(stripeEvent('customer.subscription.updated', object, { id, created: e.created }))).toBe(true);
					const canceling = e.flag || (e.cancelAt !== null && e.cancelAt <= END);
					if (!applied || e.created > applied.created || (e.created === applied.created && id > appliedId)) {
						applied = e;
						appliedId = id;
						if (e.card && e.card !== card) {
							card = e.card;
							autoOn = 0;
						}
						if (lifetime && !canceling && BILLING.includes(e.status)) {
							updates += 1;
							liveScheduled = true;
						}
					} else if (e.created === applied.created && lifetime && BILLING.includes(liveState.status) && !liveScheduled) {
						updates += 1;
						liveScheduled = true;
					}
				}
				const last = applied!;
				expect(await orgRow()).toMatchObject({
					stripeSubscriptionStatus: last.status,
					stripeSubscriptionPeriodStart: iso(last.start),
					stripeSubscriptionPeriodEnd: iso(END),
					stripeSubscriptionCancelAtPeriodEnd: last.flag || (last.cancelAt !== null && last.cancelAt <= END) ? 1 : 0,
					plan: lifetime ? 'lifetime' : BILLING.includes(last.status) ? 'hosted' : 'free',
					stripeDefaultPmId: card,
					autoTopupEnabled: autoOn,
					autoTopupState: enabled && !autoOn ? 'disabled' : 'idle'
				});
				expect(mocks.subscriptionsUpdate).toHaveBeenCalledTimes(updates);
				for (const call of mocks.subscriptionsUpdate.mock.calls) expect(call).toEqual(['sub_1', { cancel_at_period_end: true }]);
			}),
			{ numRuns: 250 }
		);
	});

	test('a malformed subscription event changes nothing and stays unprocessed', async () => {
		const good = { id: 'sub_1', customer: 'cus_1', status: 'active', current_period_start: 1_800_000_000, current_period_end: END, cancel_at_period_end: false };
		const broken = fc.constantFrom<[Obj, string]>(
			[{ default_payment_method: { id: 123 } }, 'malformed default_payment_method'],
			[{ default_payment_method: '' }, 'malformed default_payment_method'],
			[{ default_payment_method: {} }, 'malformed default_payment_method'],
			[{ cancel_at: 'soon' }, 'cancel_at'],
			[{ cancel_at_period_end: 1 }, 'cancel_at_period_end'],
			[{ status: undefined }, 'missing subscription id or status'],
			[{ current_period_start: undefined, items: { data: [] } }, 'no subscription items'],
			[{ current_period_start: undefined }, 'malformed object'],
			[{ current_period_start: -1 }, 'current_period_start'],
			[{ current_period_end: 1.5 }, 'current_period_end']
		);
		await fc.assert(
			fc.asyncProperty(broken, async ([patch, message]) => {
				await fresh();
				await seedOrg({ stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1' });
				const before = await orgRow();
				await expect(handleStripeEvent(stripeEvent('customer.subscription.updated', { ...good, ...patch }, { id: 'evt_bad' }))).rejects.toThrow(message);
				expect(await orgRow()).toEqual(before);
				expect((await receipt('evt_bad'))?.processedAt).toBeNull();
			}),
			{ numRuns: 100 }
		);
	});
});

describe('customer portal card changes', () => {
	const card = fc.constantFrom('pm_a', 'pm_b', 'pm_1');
	const value = fc.oneof(
		card.map((id) => ({ sent: id as unknown, card: id as string | null })),
		card.map((id) => ({ sent: { id } as unknown, card: id as string | null })),
		fc.constant({ sent: null as unknown, card: null as string | null }),
		fc.constant(undefined)
	);

	test('updates apply in envelope order, ties read the live customer, and a new card always needs fresh consent', async () => {
		const update = fc.record({ created: fc.integer({ min: 1, max: 4 }), value });
		await fc.assert(
			fc.asyncProperty(fc.array(update, { minLength: 1, maxLength: 5 }), fc.option(card, { nil: null }), fc.constantFrom(0, 1, null), fc.constantFrom('idle', 'in_flight'), async (updates, liveCard, enabled, state) => {
				await fresh();
				await seedOrg({ stripeCustomerId: 'cus_1', stripeDefaultPmId: 'pm_1', autoTopupEnabled: enabled, autoTopupState: state });
				world.customers.set('cus_1', { id: 'cus_1', invoice_settings: liveCard === null ? {} : { default_payment_method: updates.length % 2 ? liveCard : { id: liveCard } } });
				let current: string | null = 'pm_1';
				let cursor: number | null = null;
				let cursorId = '';
				let autoOn = enabled;
				let autoState: string = state;
				for (const [i, u] of updates.entries()) {
					const id = `evt_cu_${i}`;
					const settings = u.value ? { default_payment_method: u.value.sent } : {};
					errorLog.mockClear();
					infoLog.mockClear();
					expect(await handleStripeEvent(stripeEvent('customer.updated', { id: 'cus_1', invoice_settings: settings }, { id, created: u.created }))).toBe(true);
					if (u.value && cursor !== null && u.created < cursor) expect(logged()).toContain(id);
					if (!u.value || (cursor !== null && u.created < cursor)) continue;
					const incoming = cursor === u.created ? liveCard : u.value.card;
					let turnedOff = false;
					const cards = [current, incoming].filter((pm): pm is string => pm !== null);
					const changed = incoming !== current;
					if (changed) {
						current = incoming;
						if (autoOn === 1) {
							autoOn = 0;
							autoState = 'disabled';
							turnedOff = true;
						}
					}
					const [told, silent] = turnedOff ? [logged(), informed()] : [informed(), logged()];
					if (changed) for (const name of ['org-1', ...cards]) expect(told).toContain(name);
					else expect(told).toBe('');
					expect(silent).toBe('');
					cursor = u.created;
					cursorId = id;
				}
				expect(await orgRow()).toMatchObject({
					stripeDefaultPmId: current,
					stripeCustomerLastEventCreated: cursor,
					stripeCustomerLastEventId: cursor === null ? null : cursorId,
					autoTopupEnabled: autoOn,
					autoTopupState: autoState
				});
			}),
			{ numRuns: 150 }
		);
	});

	test('concurrent deliveries never move the card or cursor backwards', async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }), fc.constantFrom('pm_a', 'pm_b', 'pm_c', 'pm_1'), async (first, second, liveCard) => {
				await fresh();
				await seedOrg({ stripeCustomerId: 'cus_1', stripeDefaultPmId: 'pm_1' });
				world.customers.set('cus_1', { id: 'cus_1', invoice_settings: { default_payment_method: liveCard } });
				const deliver = (created: number, pm: string) => handleStripeEvent(stripeEvent('customer.updated', { id: 'cus_1', invoice_settings: { default_payment_method: pm } }, { created }));
				expect(await Promise.all([deliver(first, 'pm_a'), deliver(second, 'pm_b')])).toEqual([true, true]);
				const org = await orgRow();
				expect(org.stripeCustomerLastEventCreated).toBe(Math.max(first, second));
				expect(org.stripeDefaultPmId).toBe(first === second ? liveCard : first > second ? 'pm_a' : 'pm_b');
			}),
			{ numRuns: 100 }
		);
	});

	test('values that cannot be trusted are refused and nothing is stored', async () => {
		const tomorrow = () => Math.floor(Date.now() / 1000) + 86_400;
		const broken = fc.oneof(
			fc.constantFrom<unknown>({ id: 123 }, '', {}, 7).map((sent) => ({ sent, created: 200, live: undefined as unknown, message: 'malformed' })),
			fc.constantFrom<unknown>(undefined, 200.5, -5, 0, Number.MAX_SAFE_INTEGER + 1, '200', tomorrow() + 100).map((created) => ({ sent: 'pm_2' as unknown, created, live: undefined as unknown, message: 'created' })),
			fc.constantFrom<unknown>({ deleted: true }, { invoice_settings: { default_payment_method: '' } }, { invoice_settings: { default_payment_method: { id: 9 } } }).map((live) => ({ sent: 'pm_2' as unknown, created: 100 as unknown, live, message: 'customer.updated' }))
		);
		await fc.assert(
			fc.asyncProperty(broken, async (c) => {
				await fresh();
				// A live lookup only happens on a tie with the stored cursor.
				await seedOrg({ stripeCustomerId: 'cus_1', stripeDefaultPmId: 'pm_1', stripeCustomerLastEventCreated: c.live ? 100 : null });
				if (c.live) world.customers.set('cus_1', { id: 'cus_1', ...(c.live as Obj) });
				const before = await orgRow();
				const event = stripeEvent('customer.updated', { id: 'cus_1', invoice_settings: { default_payment_method: c.sent } }, { id: 'evt_bad', created: c.created });
				await expect(handleStripeEvent(event)).rejects.toThrow(c.message);
				expect(await orgRow()).toEqual(before);
				expect((await receipt('evt_bad'))?.processedAt).toBeNull();
			}),
			{ numRuns: 100 }
		);
		await seedOrg({ stripeCustomerId: 'cus_1' }).onConflictDoNothing();
		expect(await handleStripeEvent(stripeEvent('customer.updated', { id: 'cus_1', invoice_settings: { default_payment_method: 'pm_2' } }, { created: tomorrow() - 10 }))).toBe(true);
	});

test('an enable that lands during a card change is still turned off', async () => {
		const suffix = fc.stringMatching(/^[a-z0-9]{1,8}$/);
		await fc.assert(
			fc.asyncProperty(suffix, suffix, fc.integer({ min: 1, max: 1_700_000_000 }), async (before, after, created) => {
				await fresh();
				await seedOrg({ stripeCustomerId: 'cus_1', stripeDefaultPmId: `pm_old_${before}`, autoTopupEnabled: 0, autoTopupState: 'idle' });
				const restore = intercept(
					(sql) => sql.startsWith('update "organizations"'),
					async (run) => {
						await testDb().client.execute("UPDATE organizations SET auto_topup_enabled = 1, auto_topup_state = 'idle'");
						return run();
					}
				);
				try {
					expect(await handleStripeEvent(stripeEvent('customer.updated', { id: 'cus_1', invoice_settings: { default_payment_method: `pm_new_${after}` } }, { created }))).toBe(true);
				} finally {
					restore();
				}
				expect(await orgRow()).toMatchObject({ stripeDefaultPmId: `pm_new_${after}`, autoTopupEnabled: 0, autoTopupState: 'disabled' });
			})
		);
	});

	test('a detach clears only the org card it names, even with no customer, and never a card saved mid-flight', async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom(null, 'pm_1'), fc.constantFrom('pm_1', 'pm_other'), fc.constantFrom(null, 'cus_1', 'cus_other'), fc.boolean(), async (stored, detached, customer, replaced) => {
				await fresh();
				await seedOrg({ stripeCustomerId: 'cus_1', stripeDefaultPmId: stored, autoTopupEnabled: 1, autoTopupState: 'idle' });
				const restore = replaced
					? intercept(
							(sql) => sql.startsWith('update "organizations"'),
							async (run) => {
								await testDb().client.execute("UPDATE organizations SET stripe_default_pm_id = 'pm_2'");
								return run();
							}
						)
					: () => {};
				try {
					expect(await handleStripeEvent(stripeEvent('payment_method.detached', { id: detached, customer }))).toBe(true);
				} finally {
					restore();
				}
				const named = stored === detached;
				expect(await orgRow()).toMatchObject({
					stripeDefaultPmId: named ? (replaced ? 'pm_2' : null) : stored,
					autoTopupEnabled: named && !replaced ? 0 : 1,
					autoTopupState: named && !replaced ? 'disabled' : 'idle'
				});
				expect(logged().includes('DISABLED')).toBe(named && !replaced);
				// A detach that changes nothing is still reported, by the card it named.
				expect(informed().includes(detached)).toBe(!named || replaced);
			}),
			{ numRuns: 100 }
		);
	});
});

describe('refunds', () => {
	const NOW = Date.UTC(2026, 8, 30, 13, 10);

	test('a refund revokes what it paid for only when full, and any refund of a purchase stops automatic charging unless consent is newer', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					bought: fc.constantFrom('bundle', 'subscription', 'lifetime', 'topup', 'unrelated'),
					refunded: fc.oneof(fc.constant(500), fc.constantFrom(0, 1, 499)),
					timed: fc.boolean(),
					consent: fc.constantFrom(null, 'older', 'newer'),
					refs: fc.constantFrom('intent', 'charge', 'both'),
					sub: fc.oneof({ weight: 3, arbitrary: fc.constantFrom(...STATUSES) }, { weight: 1, arbitrary: fc.constantFrom('missing', 'quixotic') })
				}),
				async (c) => {
					await fresh();
					// Stripe's refund events always carry their time, which is what newer consent is compared with.
					const occurredAt = c.timed || c.consent === 'newer' ? new Date(NOW).toISOString() : undefined;
					const consentedAt = c.consent === null ? null : c.consent === 'older' ? '2020-01-01T00:00:00.000Z' : new Date(NOW + 100).toISOString();
					await seedOrg({ stripeCustomerId: 'cus_1', autoTopupEnabled: 1, autoTopupState: 'idle', autoTopupConsentedAt: consentedAt });
					const refs = { paymentIntentId: c.refs !== 'charge' ? 'pi_1' : undefined, chargeId: c.refs !== 'intent' ? 'ch_1' : undefined };
					const payment = c.bought === 'topup' ? { id: 'pi_1', metadata: { type: 'auto_topup', org_id: 'org-1' } } : 'pi_1';
					world.charges.set('ch_1', { id: 'ch_1', customer: 'cus_1', payment_intent: payment, amount: 500, amount_refunded: c.refunded });
					if (c.bought === 'bundle') await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: 500, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', ...refs });
					if (c.bought === 'topup') await testDb().db.insert(creditTransactions).values({ orgId: 'org-1', delta: 500, reason: 'auto_topup', refType: 'payment_intent', refId: 'pi_1', paymentIntentId: 'pi_1', createdAt: new Date(NOW + 3_600_000).toISOString() });
					if (c.bought === 'topup') await testDb().db.update(organizations).set({ creditsRemaining: 500 });
					if (c.bought === 'lifetime') {
						await testDb().db.insert(stripeLifetimeEntitlements).values({ id: 1, orgId: 'org-1', slot: 1, checkoutSessionId: 'cs_lt', ...refs });
						await testDb().db.update(stripeLifetimeSlots).set({ activeOrgId: 'org-1', activeEntitlementId: 1 }).where(eq(stripeLifetimeSlots.slot, 1));
						await testDb().db.update(organizations).set({ plan: 'lifetime' });
					}
					if (c.bought === 'subscription') {
						await testDb().db.insert(stripeSubscriptionPeriods).values({ orgId: 'org-1', subscriptionId: 'sub_1', invoiceId: 'in_1', periodKey: 'p', periodStart: iso(1_700_000_000), periodEnd: iso(1_702_000_000), includedCredits: 100, ...refs });
					}
					if (c.sub !== 'missing') world.subs.set('sub_1', { id: 'sub_1', status: c.sub });
					const run = () => reverseCharge('ch_1', 'refund', undefined, occurredAt);
					const full = c.refunded === 500;
					const ours = c.bought !== 'unrelated';
					const paused = ours && c.refunded > 0 && c.consent !== 'newer';
					if (full && c.bought === 'subscription' && c.sub === 'quixotic') {
						await expect(run()).rejects.toThrow('unknown status');
					} else {
						const reversed = full && ours;
						expect(await run()).toBe(reversed);
						const org = await orgRow();
						expect(org.autoTopupEnabled).toBe(paused ? 0 : 1);
						expect(org.autoTopupPauseReason).toBe(paused ? 'refund' : null);
						expect(await testDb().db.select().from(stripeAutoTopupRecoveries)).toEqual([]);
						if (c.bought === 'bundle' || c.bought === 'topup') expect(await getCredits('org-1')).toBe(full ? 0 : 500);
						if (c.bought === 'lifetime') {
							expect((await entitlements())[0].status).toBe(full ? 'released' : 'active');
							expect(org.plan).toBe(full ? 'free' : 'lifetime');
						}
						if (c.bought === 'subscription') expect((await periods())[0].status).toBe(full ? 'refunded' : 'paid');
						expect(mocks.subscriptionsCancel).toHaveBeenCalledTimes(full && c.bought === 'subscription' && RUNNING.includes(c.sub) ? 1 : 0);
						const queued = await testDb().db.select().from(stripePendingReversals);
						expect(queued).toMatchObject(full && !ours ? [{ chargeId: 'ch_1', reason: 'refund' }] : []);
						if (c.refunded > 0 && !full) expect(logged()).toContain('not a full refund');
						// A replay after the owner consents again takes nothing twice and leaves the consent alone.
						await testDb().db.update(organizations).set({ autoTopupEnabled: 1, autoTopupState: 'idle', autoTopupPauseReason: null, autoTopupConsentedAt: new Date(Date.now() + 3_600_000).toISOString() });
						const rows = await ledger();
						await run();
						expect((await orgRow()).autoTopupEnabled).toBe(1);
						expect(await ledger()).toEqual(rows);
						expect(mocks.subscriptionsCancel).toHaveBeenCalledTimes(full && c.bought === 'subscription' && RUNNING.includes(c.sub) ? 1 : 0);
					}
				}
			),
			{ numRuns: 300 }
		);
	});

	test('a refund recorded before refunds were observed keeps later consent on replay', async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 1_000_000 }), async (gap) => {
				await fresh();
				await seedOrg({ autoTopupEnabled: 1, autoTopupState: 'idle' });
				await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: 500, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', chargeId: 'ch_1' });
				await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: -500, reason: 'refund', refType: 'refund', refId: 'ch_1', chargeId: 'ch_1' });
				await testDb().db.update(creditTransactions).set({ createdAt: new Date(NOW).toISOString() }).where(eq(creditTransactions.reason, 'refund'));
				await testDb().db.update(organizations).set({ autoTopupEnabled: 1, autoTopupState: 'idle', autoTopupPauseReason: null, autoTopupConsentedAt: new Date(NOW + gap).toISOString() });
				world.charges.set('ch_1', { id: 'ch_1', amount: 500, amount_refunded: 500 });
				await reverseCharge('ch_1', 'refund');
				expect((await orgRow()).autoTopupEnabled).toBe(1);
				expect(await getCredits('org-1')).toBe(0);
			}),
			{ numRuns: 100 }
		);
	});

	test('impossible refund amounts and event times are refused before anything changes', async () => {
		const amounts = fc.constantFrom<unknown[]>([500, NaN], [500, Infinity], [500, -1], [500, 501], [500, 0.5], [500, undefined], [0, 0], [-500, 0], [1.5, 1], [undefined, 0], ['500', 500]);
		const times = fc.constantFrom<unknown>(undefined, '1800000000', -1, 0, 0.5, Math.floor(Date.now() / 1000) + 172_800);
		await fc.assert(
			fc.asyncProperty(amounts, times, async ([amount, amount_refunded], created) => {
				await fresh();
				await seedOrg({ autoTopupEnabled: 1 });
				await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: 500, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', chargeId: 'ch_1' });
				world.charges.set('ch_1', { id: 'ch_1', amount, amount_refunded });
				await expect(reverseCharge('ch_1', 'refund')).rejects.toThrow(/refund has an invalid amount/);
				mocks.chargesRetrieve.mockClear();
				await expect(handleStripeEvent(stripeEvent('charge.refunded', { id: 'ch_1' }, { created }))).rejects.toThrow('created timestamp');
				expect(mocks.chargesRetrieve).not.toHaveBeenCalled();
				expect((await orgRow()).autoTopupEnabled).toBe(1);
				expect(await getCredits('org-1')).toBe(500);
			}),
			{ numRuns: 100 }
		);
	});

	test('a refund that beats fulfillment is traced to its org through a trusted purchase link only', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					link: fc.constantFrom('attempt', 'metadata', 'metadata', 'bare session', 'topup', 'invoice', 'tracked subscription', 'none'),
					customerMatches: fc.oneof({ weight: 3, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
					orgMatches: fc.oneof({ weight: 3, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
					product: fc.constantFrom('lifetime', 'hosted', 'test', 'bundle', 'foreign'),
					full: fc.boolean(),
					erased: fc.boolean()
				}),
				async (c) => {
					await fresh();
					await seedOrg({ stripeCustomerId: 'cus_1', stripeSubscriptionId: c.link === 'tracked subscription' ? 'sub_1' : null, autoTopupEnabled: 1, autoTopupState: 'idle' });
					const customer = c.customerMatches ? 'cus_1' : 'cus_other';
					const org = c.orgMatches ? 'org-1' : 'org-other';
					const metadata = c.product === 'bundle' ? { org_id: org, bundle: 'credits_500' } : { org_id: org, product: c.product };
					world.charges.set('ch_1', {
						id: 'ch_1',
						customer,
						payment_intent: c.link === 'topup' ? { id: 'pi_1', metadata: { type: 'auto_topup', org_id: org } } : 'pi_1',
						amount: 500,
						amount_refunded: c.full ? 500 : 100
					});
					if (c.erased) world.customers.set(customer, { id: customer, deleted: true });
					if (c.link === 'attempt') {
						await testDb().db.insert(stripeCheckoutAttempts).values({ orgId: 'org-1', attemptId: 'a', product: 'lifetime', idempotencyKey: 'k', stripeSessionId: 'cs_1' });
						putSession('cs_1', { payment_intent: 'pi_1', metadata: {} });
					}
					if (c.link === 'metadata') putSession('cs_1', { payment_intent: 'pi_1', metadata, customer });
					if (c.link === 'bare session') putSession('cs_1', { payment_intent: 'pi_1', metadata: null, customer });
					if (c.link === 'invoice' || c.link === 'tracked subscription') {
						world.invoices.set('in_1', { id: 'in_1', payment: { payment_intent: 'pi_1' }, parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } } });
						world.subs.set('sub_1', { id: 'sub_1', status: 'active', customer, metadata });
					}
					const linked = {
						attempt: true,
						metadata: c.customerMatches && c.orgMatches && c.product !== 'foreign',
						topup: c.customerMatches && c.orgMatches,
						invoice: c.customerMatches && c.orgMatches && (c.product === 'hosted' || c.product === 'test'),
						'tracked subscription': true,
						'bare session': false,
						none: false
					}[c.link];
					expect(await reverseCharge('ch_1', 'refund')).toBe(false);
					const gone = !linked && c.erased;
					const row = await orgRow();
					expect(row.autoTopupEnabled).toBe(linked ? 0 : 1);
					expect(row.autoTopupPauseReason).toBe(linked ? 'refund' : null);
					if (gone) {
						expect(await testDb().db.select().from(stripeRefundObservations)).toEqual([]);
						expect(await testDb().db.select().from(stripePendingReversals)).toEqual([]);
					} else {
						expect(await testDb().db.select().from(stripeRefundObservations)).toMatchObject([{ chargeId: 'ch_1' }]);
						expect(await testDb().db.select().from(stripePendingReversals)).toHaveLength(c.full ? 1 : 0);
					}
					expect(mocks.subscriptionsCancel).toHaveBeenCalledTimes(!gone && c.full && (c.link === 'invoice' || c.link === 'tracked subscription') ? 1 : 0);
				}
			),
			{ numRuns: 200 }
		);
	});

	test('only refunding a payment other than the top-up in flight leaves that attempt to be reconciled', async () => {
		const at = fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 });
		await fc.assert(
			fc.asyncProperty(at, fc.integer({ min: 120_000, max: 1_000_000_000 }), fc.boolean(), async (attempt, earlier, same) => {
				await fresh();
				const attemptAt = new Date(attempt).toISOString();
				await seedOrg({ stripeCustomerId: 'cus_1', autoTopupEnabled: 1, autoTopupState: 'in_flight', autoTopupAttemptAt: attemptAt, autoTopupLastAttemptAt: attemptAt, autoTopupSubmittedAt: attemptAt });
				const metadata = { type: 'auto_topup', org_id: 'org-1', auto_topup_attempt_at: same ? attemptAt : new Date(attempt - earlier).toISOString() };
				world.charges.set('ch_1', { id: 'ch_1', customer: 'cus_1', payment_intent: { id: 'pi_1', metadata }, amount: 500, amount_refunded: 500 });
				await reverseCharge('ch_1', 'refund', undefined, new Date(attempt).toISOString());
				expect((await orgRow()).autoTopupPauseReason).toBe('refund');
				expect(await testDb().db.select().from(stripeAutoTopupRecoveries)).toMatchObject(same ? [] : [{ orgId: 'org-1', attemptAt }]);
			}),
			{ numRuns: 100 }
		);
	});

	test('ambiguous ownership of a refunded payment fails the delivery for retry', async () => {
		const response = fc.constantFrom<Obj>({ data: null }, { data: [{ id: 'cs_1' }, { id: 'cs_2' }], has_more: false }, { data: [], has_more: true });
		await fc.assert(
			fc.asyncProperty(response, async (list) => {
				await fresh();
				world.charges.set('ch_1', { id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded: 100 });
				mocks.sessionsList.mockResolvedValue(list);
				await expect(reverseCharge('ch_1', 'refund')).rejects.toThrow('invalid or ambiguous checkout ownership');
				world.customers.set('cus_1', { id: 'cus_other' });
				world.charges.set('ch_2', { id: 'ch_2', customer: 'cus_1', amount: 500, amount_refunded: 100 });
				await expect(reverseCharge('ch_2', 'refund')).rejects.toThrow('invalid customer');
			}),
			{ numRuns: 100 }
		);
	});

	test('reversals that beat their grant are applied when it lands, whatever the order, and never leave credit behind', async () => {
		await fc.assert(
			fc.asyncProperty(fc.shuffledSubarray(['refund', 'dispute'], { minLength: 1 }), fc.boolean(), fc.boolean(), async (early, won, byEvent) => {
				await fresh();
				await seedOrg({ autoTopupEnabled: 1, autoTopupState: 'idle' });
				world.charges.set('ch_1', { id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded: early.includes('refund') ? 500 : 0 });
				world.disputes.set('du_1', { id: 'du_1', charge: 'ch_1', status: 'needs_response' });
				for (const reason of early) {
					const event = reason === 'refund' ? stripeEvent('charge.refunded', { id: 'ch_1' }) : stripeEvent('charge.dispute.created', { id: 'du_1' });
					expect(await handleStripeEvent(event)).toBe(true);
				}
				expect(logged()).toContain('matched no credit grant');
				expect(await ledger()).toEqual([]);
				const disputeWon = won && early.includes('dispute');
				if (disputeWon) {
					world.disputes.set('du_1', { id: 'du_1', charge: 'ch_1', status: 'won' });
					// Nothing was taken yet, so winning gives nothing back.
					if (byEvent) expect(await handleStripeEvent(stripeEvent('charge.dispute.closed', { id: 'du_1' }))).toBe(true);
					else expect(await restoreWonDispute('du_1')).toBe(false);
				}
				putSession('cs_1');
				expect(await handleStripeEvent(stripeEvent('checkout.session.completed', { id: 'cs_1' }))).toBe(true);
				const taken = early.includes('refund') || (early.includes('dispute') && !disputeWon);
				expect(await getCredits('org-1')).toBe(taken ? 0 : 500);
				expect((await orgRow()).autoTopupEnabled).toBe(taken ? 0 : 1);
				expect(await testDb().db.select().from(stripePendingReversals)).toEqual([]);
			}),
			{ numRuns: 100 }
		);
	});
});

describe('disputes', () => {
	const step = fc.constantFrom('open du_1', 'open du_2', 'win du_1', 'win du_2', 'lose du_1', 'refund', 'crash after ledger');

	test('a dispute holds the purchase, a win returns it at most once, and refunded money is never returned', async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom('bundle', 'subscription', 'lifetime'), fc.array(step, { minLength: 1, maxLength: 8 }), async (bought, steps) => {
				await fresh();
				await seedOrg({ autoTopupEnabled: 1, autoTopupState: 'idle' });
				const refs = { paymentIntentId: 'pi_1', chargeId: 'ch_1' };
				if (bought === 'bundle') await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: 500, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', ...refs });
				if (bought === 'subscription') await testDb().db.insert(stripeSubscriptionPeriods).values({ orgId: 'org-1', subscriptionId: 'sub_1', invoiceId: 'in_1', periodKey: 'p', periodStart: iso(1_700_000_000), periodEnd: iso(1_702_000_000), includedCredits: 100, ...refs });
				if (bought === 'lifetime') {
					await testDb().db.insert(stripeLifetimeEntitlements).values({ id: 1, orgId: 'org-1', slot: 1, checkoutSessionId: 'cs_lt', ...refs });
					await testDb().db.update(stripeLifetimeSlots).set({ activeOrgId: 'org-1', activeEntitlementId: 1 }).where(eq(stripeLifetimeSlots.slot, 1));
					await testDb().db.update(organizations).set({ plan: 'lifetime' });
				}
				world.subs.set('sub_1', { id: 'sub_1', status: 'canceled' });
				world.charges.set('ch_1', { id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded: 0 });
				const opened = new Set<string>();
				const won = new Set<string>();
				let refunded = false;
				for (const current of steps) {
					const [verb, dispute] = current.split(' ');
					if (verb === 'open') {
						world.disputes.set(dispute, { id: dispute, charge: 'ch_1', status: won.has(dispute) ? 'won' : 'needs_response' });
						await handleStripeEvent(stripeEvent('charge.dispute.created', { id: dispute }));
						if (!won.has(dispute)) opened.add(dispute);
					} else if (verb === 'win' || verb === 'lose') {
						if (!opened.has(dispute) || (verb === 'lose' && won.has(dispute))) continue;
						world.disputes.set(dispute, { id: dispute, charge: 'ch_1', status: verb === 'win' ? 'won' : 'lost' });
						await handleStripeEvent(stripeEvent('charge.dispute.closed', { id: dispute }));
						if (verb === 'win') won.add(dispute);
					} else if (verb === 'refund') {
						world.charges.set('ch_1', { id: 'ch_1', payment_intent: 'pi_1', amount: 500, amount_refunded: 500 });
						await reverseCharge('ch_1', 'refund');
						refunded = true;
					} else {
						// The ledger write landed but the reversal row was not updated: redelivery must finish it.
						await testDb().db.update(stripeDisputeReversals).set({ status: 'reversed' }).where(eq(stripeDisputeReversals.status, 'restored'));
						for (const id of won) await restoreWonDispute(id);
					}
				}
				const allWon = [...opened].every((id) => won.has(id));
				const intact = !refunded && (opened.size === 0 || allWon);
				const held = refunded || (opened.size > 0 && won.size === 0);
				const credits = bought === 'bundle' ? await getCredits('org-1') : 0;
				const state = bought === 'bundle' ? (credits === 500 ? 'intact' : 'held') : bought === 'subscription' ? ((await periods())[0].status === 'paid' ? 'intact' : 'held') : (await entitlements())[0].status === 'active' ? 'intact' : 'held';
				if (bought === 'bundle') expect([0, 500]).toContain(credits);
				if (intact) expect(state).toBe('intact');
				if (held) expect(state).toBe('held');
				if (bought === 'lifetime') expect((await orgRow()).plan).toBe(state === 'intact' ? 'lifetime' : 'free');
				if (bought === 'bundle' && opened.size > 0) expect((await orgRow()).autoTopupEnabled).toBe(0);
				if (bought === 'bundle' && opened.size > 0 && !refunded) expect((await orgRow()).autoTopupState).toBe('disabled');
				expect((await ledger()).filter((row) => row.reason === 'adjust').length).toBeLessThanOrEqual(1);
			}),
			{ numRuns: 200 }
		);
	});

	test('a dispute reversal is recorded through a crash, a second dispute, a win and a refund', async () => {
		const reversal = async (disputeId: string) => (await testDb().db.select().from(stripeDisputeReversals).where(eq(stripeDisputeReversals.disputeId, disputeId)).get())!;
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 100_000 }), fc.boolean(), fc.boolean(), async (credits, crashed, refunded) => {
				await fresh();
				await seedOrg();
				await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: credits, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', chargeId: 'ch_1' });
				world.charges.set('ch_1', { id: 'ch_1', amount: 500, amount_refunded: 0 });
				for (const id of ['du_1', 'du_2']) world.disputes.set(id, { id, charge: 'ch_1', status: 'needs_response' });
				expect(await reverseDispute('du_1')).toBe(true);
				expect(await reversal('du_1')).toMatchObject({ status: 'reversed', source: 'credits' });
				if (crashed) {
					// The ledger write landed but the reversal row never moved on: redelivery finishes it.
					await testDb().db.update(stripeDisputeReversals).set({ status: 'pending' });
					expect(await reverseDispute('du_1')).toBe(false);
					expect((await reversal('du_1')).status).toBe('reversed');
				}
				expect(await reverseDispute('du_2')).toBe(false);
				expect((await reversal('du_2')).status).toBe('ignored');
				expect((await ledger()).filter((row) => row.reason === 'dispute')).toMatchObject([{ delta: -credits, refType: 'dispute', refId: 'ch_1' }]);
				if (refunded) {
					world.charges.set('ch_1', { id: 'ch_1', amount: 500, amount_refunded: 500 });
					await reverseCharge('ch_1', 'refund');
				}
				world.disputes.set('du_1', { id: 'du_1', charge: 'ch_1', status: 'won' });
				expect(await restoreWonDispute('du_1')).toBe(!refunded);
				expect((await reversal('du_1')).status).toBe(refunded ? 'ignored' : 'restored');
				expect(await restoreWonDispute('du_1')).toBe(false);
				expect(await getCredits('org-1')).toBe(refunded ? 0 : credits);
			}),
			{ numRuns: 100 }
		);
	});

test('winning after the org went unmetered closes the dispute without granting credits', async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 100_000 }), fc.integer({ min: 1, max: 100_000 }), async (credits, paid) => {
				await fresh();
				await seedOrg();
				await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: credits, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', chargeId: 'ch_1' });
				world.charges.set('ch_1', { id: 'ch_1', amount: paid, amount_refunded: 0 });
				world.disputes.set('du_1', { id: 'du_1', charge: 'ch_1', status: 'needs_response' });
				await handleStripeEvent(stripeEvent('charge.dispute.created', { id: 'du_1' }));
				await testDb().db.update(organizations).set({ plan: 'lifetime' });
				world.disputes.set('du_1', { id: 'du_1', charge: 'ch_1', status: 'won' });
				expect(await restoreWonDispute('du_1')).toBe(true);
				expect(await restoreWonDispute('du_1')).toBe(false);
				expect(await getCredits('org-1')).toBe(0);
				expect(await testDb().db.select().from(stripeDisputeReversals)).toMatchObject([{ status: 'restored', restoredAt: expect.any(String) }]);
			})
		);
	});

test('a dispute with no charge is reported and ignored', async () => {
		const suffix = fc.stringMatching(/^[a-z0-9]{1,8}$/);
		await fc.assert(
			fc.asyncProperty(suffix, suffix, fc.constantFrom('needs_response', 'under_review', 'warning_needs_response'), async (dispute, charge, status) => {
				await fresh();
				const id = `du_${dispute}`;
				world.disputes.set(id, { id, charge: null, status });
				expect(await handleStripeEvent(stripeEvent('charge.dispute.created', { id }))).toBe(true);
				expect(logged()).toContain('has no charge');
				expect(await reverseDispute(id)).toBe(false);
				expect(mocks.chargesRetrieve).not.toHaveBeenCalled();
				await expect(reverseCharge(`ch_${charge}`, 'dispute')).rejects.toThrow();
				world.charges.set(`ch_${charge}`, { id: `ch_${charge}` });
				await expect(reverseCharge(`ch_${charge}`, 'dispute')).rejects.toThrow('missing dispute id');
			})
		);
	});
});

describe('delayed payments, automatic top-up and refund outcomes', () => {
	test('expiry closes only an unfinished attempt; a failed delayed payment takes back exactly its grant and nothing else', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('checkout.session.expired', 'checkout.session.async_payment_failed'),
				fc.constantFrom('pending', 'open', 'fulfilled', 'expired', 'manual_refund_required'),
				fc.nat(800),
				fc.nat(800),
				fc.boolean(),
				fc.constantFrom('org', 'org', 'empty', 'none'),
				async (type, status, other, spent, granted, metadata) => {
					await fresh();
					await seedOrg({ autoTopupEnabled: 1, autoTopupState: 'in_flight' });
					await testDb().db.insert(stripeCheckoutAttempts).values({ orgId: 'org-1', attemptId: 'a', product: 'credits_500', idempotencyKey: 'k', stripeSessionId: 'cs_1', status });
					if (other) await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: other, reason: 'adjust', refType: 'comment', refId: 'other' });
					if (granted) await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: 500, reason: 'purchase', refType: 'checkout_session', refId: 'cs_1', paymentIntentId: 'pi_1', chargeId: 'ch_1' });
					const used = Math.min(spent, other + (granted ? 500 : 0));
					if (used) await applyLedgerDelta(testDb().db, { orgId: 'org-1', delta: -used, reason: 'consume', refType: 'comment', refId: 'spent' });
					const hasOrg = metadata === 'org';
					putSession('cs_1', { metadata: hasOrg ? { org_id: 'org-1' } : metadata === 'empty' ? {} : null });
					const failed = type === 'checkout.session.async_payment_failed';
					expect(await handleStripeEvent(stripeEvent(type, { id: 'cs_1' }))).toBe(true);
					expect(await handleStripeEvent(stripeEvent(type, { id: 'cs_1' }))).toBe(true);
					const before = other + (granted ? 500 : 0) - used;
					expect(await getCredits('org-1')).toBe(failed && granted && hasOrg ? Math.max(0, before - 500) : before);
					expect((await ledger()).filter((row) => row.reason === 'adjust' && row.refType === 'charge')).toHaveLength(failed && granted && hasOrg ? 1 : 0);
					expect((await testDb().db.select().from(stripeCheckoutAttempts).get())?.status).toBe(status === 'pending' || status === 'open' ? 'expired' : status);
					expect(await orgRow()).toMatchObject({ autoTopupEnabled: 1, autoTopupState: 'in_flight' });
				}
			),
			{ numRuns: 100 }
		);
	});

	test('a completed checkout marks its attempt fulfilled only when it granted', async () => {
		await fc.assert(
			fc.asyncProperty(fc.constantFrom('paid', 'unpaid'), fc.constantFrom('checkout.session.completed', 'checkout.session.async_payment_succeeded'), async (paymentStatus, type) => {
				await fresh();
				await seedOrg();
				await testDb().db.insert(stripeCheckoutAttempts).values({ orgId: 'org-1', attemptId: 'a', product: 'credits_500', idempotencyKey: 'k', stripeSessionId: 'cs_1', status: 'open' });
				putSession('cs_1', { payment_status: paymentStatus });
				expect(await handleStripeEvent(stripeEvent(type, { id: 'cs_1' }))).toBe(true);
				expect((await testDb().db.select().from(stripeCheckoutAttempts).get())?.status).toBe(paymentStatus === 'paid' ? 'fulfilled' : 'open');
				expect(await getCredits('org-1')).toBe(paymentStatus === 'paid' ? 500 : 0);
			}),
			{ numRuns: 100 }
		);
	});

	test('only a succeeded automatic top-up of ours grants, once, by either entry point', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('succeeded', 'succeeded', 'processing', 'canceled', 'requires_payment_method'),
				fc.constantFrom('auto_topup', 'auto_topup', 'manual', undefined),
				fc.boolean(),
				fc.boolean(),
				async (status, type, hasOrg, byEvent) => {
					await fresh();
					await seedOrg({ autoTopupState: 'in_flight' });
					world.intents.set('pi_9', { id: 'pi_9', status, latest_charge: 'ch_9', metadata: { ...(type ? { type } : {}), ...(hasOrg ? { org_id: 'org-1' } : {}), bundle: 'credits_500' } });
					const ours = status === 'succeeded' && type === 'auto_topup' && hasOrg;
					if (byEvent) expect(await handleStripeEvent(stripeEvent('payment_intent.succeeded', { id: 'pi_9' }))).toBe(true);
					else expect(await fulfillAutoTopup('pi_9')).toBe(ours);
					expect(await fulfillAutoTopup('pi_9')).toBe(false);
					expect(await getCredits('org-1')).toBe(ours ? 500 : 0);
					if (ours) expect(await orgRow()).toMatchObject({ autoTopupState: 'idle' });
				}
			),
			{ numRuns: 100 }
		);
	});

test('a failed automatic top-up reaches the failure record', async () => {
		await fc.assert(
			fc.asyncProperty(fc.stringMatching(/^[a-z0-9]{1,8}$/), fc.constantFrom('card_declined', 'expired_card', 'insufficient_funds', 'authentication_required'), async (suffix, code) => {
				await fresh();
				await seedOrg({ autoTopupState: 'in_flight', autoTopupEnabled: 1 });
				const id = `pi_${suffix}`;
				world.intents.set(id, { id, status: 'requires_payment_method', metadata: { type: 'auto_topup', org_id: 'org-1' }, last_payment_error: { code } });
				expect(await handleStripeEvent(stripeEvent('payment_intent.payment_failed', { id }))).toBe(true);
				expect((await orgRow()).autoTopupFailures).toBeGreaterThan(0);
			})
		);
	});

	test('only a dead refund of ours is escalated: it stays unprocessed and marks its checkout for a manual refund', async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom('charge.refund.updated', 'refund.updated', 'refund.failed'),
				fc.constantFrom('ungrantable', 'requested_by_customer', undefined),
				fc.constantFrom('succeeded', 'pending', 'requires_action', 'failed', 'canceled'),
				fc.boolean(),
				fc.constantFrom('pi_1', { id: 'pi_1' }, null),
				fc.boolean(),
				async (type, reason, status, withSession, intent, bare) => {
					await fresh();
					await seedOrg();
					await testDb().db.insert(stripeCheckoutAttempts).values({ orgId: 'org-1', attemptId: 'a', product: 'lifetime', idempotencyKey: 'k', stripeSessionId: 'cs_1', status: 'fulfilled' });
					const metadata = { ...(reason ? { reason } : {}), ...(withSession ? { checkout_session_id: 'cs_1' } : {}) };
					// A refund made by hand can carry no metadata at all.
					const event = stripeEvent(type, { id: 're_1', status, metadata: bare ? null : metadata, payment_intent: intent }, { id: 'evt_re' });
					const dead = !bare && reason === 'ungrantable' && (status === 'failed' || status === 'canceled');
					if (dead) {
						await expect(handleStripeEvent(event)).rejects.toThrow('MANUAL REFUND REQUIRED');
						expect(logged()).toContain(intent ? 'pi_1' : 'unknown');
					} else expect(await handleStripeEvent(event)).toBe(true);
					expect(Boolean((await receipt('evt_re'))?.processedAt)).toBe(!dead);
					expect((await testDb().db.select().from(stripeCheckoutAttempts).get())?.status).toBe(dead && withSession ? 'manual_refund_required' : 'fulfilled');
				}
			),
			{ numRuns: 100 }
		);
	});
});
