// Credits under failure: generated purchases, refunds, redeliveries and debits for two
// customers, on a database built from the migrations. Only Stripe is faked. After every
// step each balance equals one added up separately by the test.
import type { Client } from '@libsql/client';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import fc from 'fast-check';
import type Stripe from 'stripe';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import * as schema from '$lib/server/db/schema';
import { createMigratedDb } from '$lib/server/db/migratedDb';
import { withBusyRetry } from '$lib/server/db';
import { CREDIT_BUNDLES, bundleById } from '$lib/server/stripe/bundles';
import { handleStripeEvent } from '$lib/server/stripe/webhooks';
import { consumeCreditsBulk } from './ledger';

const holder = vi.hoisted(() => ({ db: null as unknown }));
const stripe = vi.hoisted(() => ({
	sessionsRetrieve: vi.fn(),
	sessionsList: vi.fn(),
	chargesRetrieve: vi.fn(),
	customersUpdate: vi.fn(),
	customersRetrieve: vi.fn(),
	invoicePaymentsList: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: { MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' } }));
vi.mock('$lib/server/db', async (importOriginal) => ({
	...await importOriginal<typeof import('$lib/server/db')>(),
	get db() {
		return holder.db;
	}
}));
vi.mock('$lib/server/stripe/client', () => ({
	getStripe: () => ({
		checkout: { sessions: { retrieve: stripe.sessionsRetrieve, list: stripe.sessionsList } },
		charges: { retrieve: stripe.chargesRetrieve },
		customers: { update: stripe.customersUpdate, retrieve: stripe.customersRetrieve },
		invoicePayments: { list: stripe.invoicePaymentsList }
	})
}));

let client: Client;
const db = () => holder.db as ReturnType<typeof drizzle<typeof schema>>;

beforeAll(async () => {
	client = await createMigratedDb('file::memory:?cache=shared');
	holder.db = drizzle(client, { schema });
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => client.close());

const ORGS = ['org-a', 'org-b'] as const;
const TABLES = ['credit_transactions', 'stripe_events', 'stripe_pending_reversals', 'stripe_refund_observations', 'stripe_auto_topup_recoveries', 'organizations'];

type Purchase = { org: number; bundle: string };
type Op =
	| { kind: 'purchase'; index: number; event: 'completed' | 'async_payment_succeeded'; deliveries: number; cardFails: boolean; refundMidway: boolean }
	| { kind: 'refund'; index: number; full: boolean }
	| { kind: 'refundEvent'; index: number; deliveries: number }
	| { kind: 'debit'; org: number; refs: number[]; alsoRefs: number[] | null; rollback: boolean };

const index = fc.nat(2);
const refs = fc.uniqueArray(fc.nat(7), { minLength: 1, maxLength: 5 });
const opArb: fc.Arbitrary<Op> = fc.oneof(
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant('purchase' as const), index, event: fc.constantFrom('completed' as const, 'async_payment_succeeded' as const), deliveries: fc.integer({ min: 1, max: 2 }), cardFails: fc.boolean(), refundMidway: fc.boolean() }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant('refund' as const), index, full: fc.boolean() }) },
	{ weight: 2, arbitrary: fc.record({ kind: fc.constant('refundEvent' as const), index, deliveries: fc.integer({ min: 1, max: 2 }) }) },
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant('debit' as const), org: fc.nat(1), refs, alsoRefs: fc.option(refs), rollback: fc.boolean() }) }
);
const worldArb = fc.record({
	purchases: fc.array(fc.record({ org: fc.nat(1), bundle: fc.constantFrom(...CREDIT_BUNDLES.map((bundle) => bundle.id)) }), { minLength: 1, maxLength: 3 }),
	ops: fc.array(opArb, { minLength: 1, maxLength: 12 })
});

function createWorld(purchases: Purchase[]) {
	// The test's own books: null until an organization's first grant.
	const balances: (number | null)[] = [null, null];
	const anchored: Set<string>[] = [new Set(), new Set()];
	const state = purchases.map(() => ({ refunded: 0, granted: false, reversed: false, reversalWaiting: false }));
	const processed = new Set<string>();
	let cardFails = false;
	let midway: number | null = null;

	const priceOf = (i: number) => bundleById(purchases[i].bundle).priceCents;
	const creditsOf = (i: number) => bundleById(purchases[i].bundle).credits;
	const customerOf = (i: number) => `cus_${purchases[i].org}`;
	const fullyRefunded = (i: number) => state[i].refunded === priceOf(i);
	const charge = (i: number) => ({ id: `ch_${i}`, amount: priceOf(i), amount_refunded: state[i].refunded, refunded: fullyRefunded(i), disputed: false, customer: customerOf(i) });
	const session = (i: number) => ({
		id: `cs_${i}`, mode: 'payment', status: 'complete', payment_status: 'paid', customer: customerOf(i),
		metadata: { org_id: ORGS[purchases[i].org], bundle: purchases[i].bundle },
		payment_intent: { id: `pi_${i}`, latest_charge: charge(i), payment_method: `pm_${i}` }
	});
	const indexIn = (id: string) => Number(id.slice(id.indexOf('_') + 1));

	stripe.sessionsRetrieve.mockReset().mockImplementation(async (id: string) => {
		const i = indexIn(id);
		const snapshot = session(i);
		// The refund arrives after Stripe answered and before the grant is written.
		if (midway === i) {
			midway = null;
			state[i].refunded = priceOf(i);
			await refundEvent(i, 1);
		}
		return snapshot;
	});
	stripe.sessionsList.mockReset().mockImplementation(async ({ payment_intent }: { payment_intent: string }) => ({ data: [session(indexIn(payment_intent))], has_more: false }));
	stripe.chargesRetrieve.mockReset().mockImplementation(async (id: string) => ({ ...charge(indexIn(id)), payment_intent: { id: `pi_${indexIn(id)}`, metadata: {} } }));
	stripe.customersUpdate.mockReset().mockImplementation(async () => {
		if (cardFails) throw new Error('card save failed');
		return {};
	});
	stripe.customersRetrieve.mockReset().mockImplementation(async (id: string) => ({ id, deleted: false }));
	stripe.invoicePaymentsList.mockReset().mockResolvedValue({ data: [] });
	const stripeCalls = () => Object.values(stripe).reduce((sum, call) => sum + call.mock.calls.length, 0);

	/** Delivers one event, possibly several times at once, and reports whether it was acknowledged. */
	async function deliver(eventId: string, type: string, object: Record<string, unknown>, deliveries: number) {
		const event = { id: eventId, type, created: Math.floor(Date.now() / 1000), data: { object } } as unknown as Stripe.Event;
		const calls = stripeCalls();
		const results = await Promise.allSettled(Array.from({ length: deliveries }, () => withBusyRetry(() => handleStripeEvent(event))));
		const acknowledged = results.some((result) => result.status === 'fulfilled');
		if (processed.has(eventId)) expect(stripeCalls(), `${eventId} ran again after it was processed`).toBe(calls);
		return acknowledged;
	}

	async function refundEvent(i: number, deliveries: number) {
		if (state[i].refunded === 0) return;
		const eventId = `evt_refund_${i}_${state[i].refunded}`;
		const full = fullyRefunded(i);
		const fresh = !processed.has(eventId);
		if (fresh && full) {
			const books = state[i];
			const org = purchases[i].org;
			if (books.granted && !books.reversed) {
				balances[org] = Math.max(0, (balances[org] ?? 0) - creditsOf(i));
				books.reversed = true;
			} else if (!books.granted) books.reversalWaiting = true;
		}
		expect(await deliver(eventId, 'charge.refunded', { id: `ch_${i}`, object: 'charge' }, deliveries), `${eventId} was not acknowledged`).toBe(true);
		processed.add(eventId);
	}

	async function purchaseEvent(op: Extract<Op, { kind: 'purchase' }>, i: number) {
		const eventId = `evt_${op.event}_${i}`;
		const books = state[i];
		const org = purchases[i].org;
		const fresh = !processed.has(eventId);
		const refusedLate = fullyRefunded(i);
		cardFails = op.cardFails;
		midway = fresh && !refusedLate && op.refundMidway ? i : null;
		const acknowledged = await deliver(eventId, `checkout.session.${op.event}`, { id: `cs_${i}`, object: 'checkout.session' }, op.deliveries);
		midway = null;
		cardFails = false;
		if (!fresh) return;
		if (!refusedLate && !books.granted) {
			books.granted = true;
			balances[org] = (balances[org] ?? 0) + creditsOf(i);
			// A reversal that beat its grant is taken as the grant lands.
			if (books.reversalWaiting) {
				balances[org] = Math.max(0, (balances[org] as number) - creditsOf(i));
				books.reversed = true;
			}
		}
		expect(acknowledged, `${eventId} acknowledgement`).toBe(refusedLate || !op.cardFails);
		if (acknowledged) processed.add(eventId);
	}

	async function debit(op: Extract<Op, { kind: 'debit' }>) {
		const orgId = ORGS[op.org];
		const ids = (list: number[]) => list.map((ref) => `comment-${ref}`);
		if (op.rollback) {
			const failure = new Error('the rest of the run failed');
			await expect(db().transaction(async (tx) => {
				await consumeCreditsBulk(tx, orgId, 'comment', ids(op.refs));
				throw failure;
			})).rejects.toBe(failure);
			return;
		}
		const batches = [ids(op.refs), ...(op.alsoRefs ? [ids(op.alsoRefs)] : [])];
		const results = await Promise.all(batches.map((batch) => withBusyRetry(() => consumeCreditsBulk(db(), orgId, 'comment', batch))));
		const charged = results.flatMap((result) => result.charged);
		const unpaid = new Set(batches.flat().filter((id) => !anchored[op.org].has(id)));
		const balance = balances[op.org];
		expect(charged.length, 'charged comments').toBe(balance === null ? 0 : Math.min(unpaid.size, balance));
		expect(new Set(charged).size, 'one comment charged twice').toBe(charged.length);
		expect(charged.filter((id) => !unpaid.has(id)), 'an already paid comment was charged').toEqual([]);
		charged.forEach((id) => anchored[op.org].add(id));
		if (balance !== null) balances[op.org] = balance - charged.length;
	}

	async function run(op: Op) {
		if (op.kind === 'debit') return debit(op);
		const i = op.index % purchases.length;
		if (op.kind === 'purchase') return purchaseEvent(op, i);
		if (op.kind === 'refundEvent') return refundEvent(i, op.deliveries);
		// Stripe's cumulative refunded amount only grows.
		state[i].refunded = Math.max(state[i].refunded, op.full ? priceOf(i) : Math.floor(priceOf(i) / 2));
	}

	async function expectBooks(step: string) {
		for (const [org, orgId] of ORGS.entries()) {
			const row = await db().select({ balance: schema.organizations.creditsRemaining }).from(schema.organizations).where(eq(schema.organizations.id, orgId)).get();
			expect(row?.balance, `${orgId} balance after ${step}`).toBe(balances[org]);
		}
	}

	return { run, expectBooks };
}

test('each balance matches the books through redelivered, reordered and concurrent events, debits and rollbacks', async () => {
	await fc.assert(fc.asyncProperty(worldArb, async ({ purchases, ops }) => {
		for (const table of TABLES) await client.execute(`DELETE FROM ${table}`);
		await db().insert(schema.organizations).values(ORGS.map((id, org) => ({ id, name: id, stripeCustomerId: `cus_${org}` })));
		const world = createWorld(purchases);
		for (const op of ops) {
			await world.run(op);
			await world.expectBooks(JSON.stringify(op));
		}
		// Stripe redelivers until every event is acknowledged.
		for (let i = 0; i < purchases.length; i += 1) {
			await world.run({ kind: 'purchase', index: i, event: 'completed', deliveries: 1, cardFails: false, refundMidway: false });
			await world.run({ kind: 'refundEvent', index: i, deliveries: 1 });
			await world.expectBooks(`the redelivery of purchase ${i}`);
		}
	}), { numRuns: 150 });
}, 120_000);
