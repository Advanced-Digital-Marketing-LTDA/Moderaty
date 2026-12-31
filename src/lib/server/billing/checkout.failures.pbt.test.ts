import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ customer: vi.fn(), create: vi.fn() }));

vi.mock('$lib/server/stripe/client', () => ({
	getStripe: () => ({
		customers: { create: mocks.customer },
		checkout: { sessions: { create: mocks.create, retrieve: async (id: string) => ({ id, status: 'expired' }) } },
		prices: { retrieve: async (id: string) => ({ id, type: 'one_time' }) }
	})
}));
vi.mock('$env/dynamic/private', () => ({
	env: { APP_URL: 'https://app.example', STRIPE_TEST_PRODUCT: 'price_test', TEST_CHECKOUT_OPERATOR_EMAIL: 'owner@example.com' }
}));

import '$lib/server/testarbitraries';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { organizations, stripeCheckoutAttempts } from '$lib/server/db/schema';
import type { SessionUser } from '$lib/server/session';
import { createCreditCheckout, createPlanCheckout, createTestCheckout } from './checkout';

const TABLES = ['organizations', 'stripe_lifetime_slots', 'stripe_lifetime_entitlements', 'stripe_checkout_attempts'];
setupTestDb(TABLES);

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const OWNER: SessionUser = { id: 'user-1', email: 'owner@example.com', displayName: 'Owner', plan: 'free', orgId: 'org-1', orgName: 'Org', orgRole: 'owner' };
const BUY = {
	bundle: (attempt: string) => createCreditCheckout('org-1', OWNER, 'credits_500', attempt),
	hosted: (attempt: string) => createPlanCheckout('org-1', OWNER, 'hosted', attempt),
	lifetime: (attempt: string) => createPlanCheckout('org-1', OWNER, 'lifetime', attempt),
	test: (attempt: string) => createTestCheckout('org-1', OWNER, attempt)
};
const productArb = fc.constantFrom(...(Object.keys(BUY) as (keyof typeof BUY)[]));
const attemptArb = fc.stringMatching(/^[a-z0-9]{8,20}$/);
const opened = { id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' };

async function freshOrg(values: Partial<typeof organizations.$inferInsert> = {}): Promise<void> {
	await wipeTables(TABLES);
	await testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', ...values });
	mocks.customer.mockReset().mockResolvedValue({ id: 'cus_1' });
	mocks.create.mockReset().mockResolvedValue(opened);
}
const attempts = () => testDb().db.select().from(stripeCheckoutAttempts).all();
/** What keeps an account from being removed for having no credits. */
const inFlight = async () => (await attempts()).filter((row) => ['pending', 'open', 'manual_refund_required'].includes(row.status));

const refusals = [
	['hosted', { plan: 'hosted', stripeSubscriptionId: 'sub_1', stripeSubscriptionStatus: 'active' }],
	['hosted', { plan: 'lifetime' }],
	['lifetime', { plan: 'hosted', stripeSubscriptionId: 'sub_1', stripeSubscriptionStatus: 'active' }],
	['lifetime', { plan: 'lifetime' }],
	['lifetime', 'sold out'],
	['bundle', { plan: 'lifetime' }]
] as const;

test('a purchase the org cannot make records nothing and never reaches Stripe', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...refusals), attemptArb, async ([product, state], attempt) => {
			await freshOrg(state === 'sold out' ? {} : state);
			if (state === 'sold out') await testDb().client.execute("UPDATE stripe_lifetime_slots SET active_org_id = 'org-1'");
			await expect(BUY[product](attempt)).rejects.toThrow();
			expect(await attempts()).toEqual([]);
			expect(mocks.customer).not.toHaveBeenCalled();
			expect(mocks.create).not.toHaveBeenCalled();
		})
	);
});

test('a checkout that fails to start leaves nothing in flight, and the same attempt can still be retried', async () => {
	const failure = fc.constantFrom('customer', 'session', 'no id', 'no url');
	await fc.assert(
		fc.asyncProperty(productArb, attemptArb, failure, fc.boolean(), async (product, attempt, failed, replacing) => {
			await freshOrg();
			// The attempt may be replacing a session Stripe has since expired.
			if (replacing) await BUY[product](attempt);
			if (replacing && failed === 'customer') await testDb().db.update(organizations).set({ stripeCustomerId: null });
			const cause = new Error('Stripe is down');
			if (failed === 'customer') mocks.customer.mockRejectedValueOnce(cause);
			else if (failed === 'session') mocks.create.mockRejectedValueOnce(cause);
			else mocks.create.mockResolvedValueOnce(failed === 'no id' ? { url: opened.url } : { id: 'cs_2' });
			mocks.create.mockClear();

			await expect(BUY[product](attempt)).rejects.toThrow();
			expect(await inFlight()).toEqual([]);
			const [closed] = await attempts();

			expect(await BUY[product](attempt)).toBe(opened.url);
			expect(await inFlight()).toMatchObject([{ attemptId: attempt, status: 'open', stripeSessionId: opened.id }]);
			// The retry asks Stripe under the same key, so a session it already made comes back.
			expect(mocks.create.mock.calls.at(-1)![1]).toEqual({ idempotencyKey: closed.idempotencyKey });
		})
	);
});

test('a failed request never closes the checkout another request opened', async () => {
	await fc.assert(
		fc.asyncProperty(productArb, attemptArb, fc.boolean(), async (product, attempt, failsFirst) => {
			await freshOrg({ stripeCustomerId: 'cus_1' });
			let release!: () => void;
			const gate = new Promise<void>((resolve) => (release = resolve));
			const succeed = async () => opened;
			const fail = async (): Promise<typeof opened> => {
				if (!failsFirst) await gate;
				throw new Error('a concurrent request holds this key');
			};
			mocks.create.mockImplementationOnce(failsFirst ? fail : succeed).mockImplementationOnce(failsFirst ? async () => (await gate, opened) : fail);
			const results = [BUY[product](attempt), BUY[product](attempt)].map((call) => call.then(() => 'opened', () => 'failed'));
			// Whichever settles first does so before the other is let through.
			await Promise.race(results);
			release();
			expect((await Promise.all(results)).sort()).toEqual(['failed', 'opened']);
			expect(await inFlight()).toMatchObject([{ status: 'open', stripeSessionId: opened.id }]);
		})
	);
});

test('when the record cannot be closed the buyer still gets the checkout error, and the failure is logged', async () => {
	await fc.assert(
		fc.asyncProperty(productArb, attemptArb, async (product, attempt) => {
			await freshOrg();
			const cause = new Error('Stripe is down');
			const closeError = new Error('write failed');
			mocks.create.mockRejectedValueOnce(cause);
			const db = testDb().db;
			const update = db.update.bind(db);
			const spy = vi.spyOn(db, 'update').mockImplementation(((table: typeof stripeCheckoutAttempts) => ({
				set: (values: { status?: string }) => {
					if (values.status === 'expired') throw closeError;
					return update(table).set(values);
				}
			})) as never);
			vi.mocked(console.error).mockClear();
			try {
				await expect(BUY[product](attempt)).rejects.toBe(cause);
			} finally {
				spy.mockRestore();
			}
			expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/\S/), { orgId: 'org-1', attemptId: attempt, closeError });
		})
	);
});
