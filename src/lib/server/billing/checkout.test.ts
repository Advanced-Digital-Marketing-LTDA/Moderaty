import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	stripe: {
		customers: { create: vi.fn() },
		checkout: { sessions: { create: vi.fn(), retrieve: vi.fn() } },
		prices: { retrieve: vi.fn(), list: vi.fn() },
		products: { retrieve: vi.fn() }
	}
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/stripe/client', () => ({ getStripe: () => mocks.stripe }));

import { organizations, stripeCheckoutAttempts, stripeLifetimeEntitlements, stripeLifetimeSlots } from '$lib/server/db/schema';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
import { CREDIT_BUNDLES } from '$lib/server/stripe/bundles';
import type { SessionUser } from '$lib/server/session';
import { checkoutRejectionMessage, createCreditCheckout, createPlanCheckout, createTestCheckout, getOrCreateStripeCustomer, isTestCheckoutOperator, markCheckoutAttemptFulfilled } from './checkout';
import { HOSTED_INCLUDED_CREDITS, INCLUDED_CREDITS_METADATA_KEY, isActiveSubscriptionStatus, PLAN_PRICES } from './plans';

const TABLES = ['organizations', 'stripe_lifetime_slots', 'stripe_lifetime_entitlements', 'stripe_checkout_attempts'];
setupTestDb(TABLES);

const OPERATOR = 'operator@example.com';
const PURCHASABLE = CREDIT_BUNDLES.filter((bundle) => !bundle.hiddenFromPurchase);
const HIDDEN = CREDIT_BUNDLES.filter((bundle) => bundle.hiddenFromPurchase);

type ProviderSession = { id: string; url: string; status: 'open' | 'complete' | 'expired'; key: string };
let sessions: ProviderSession[] = [];
let customers = 0;
let stripeDown = false;

/** A Stripe account that, like the real one, answers a repeated idempotency key with the same session. */
function resetStripe(): void {
	vi.clearAllMocks();
	sessions = [];
	customers = 0;
	stripeDown = false;
	mocks.stripe.customers.create.mockImplementation(async () => ({ id: `cus_${++customers}` }));
	mocks.stripe.checkout.sessions.create.mockImplementation(async (_params: unknown, { idempotencyKey }: { idempotencyKey: string }) => {
		if (stripeDown) throw new Error('stripe is down');
		let session = sessions.find((candidate) => candidate.key === idempotencyKey);
		if (!session) {
			const id = `cs_${sessions.length + 1}`;
			session = { id, url: `https://checkout.stripe.com/c/pay/${id}`, status: 'open', key: idempotencyKey };
			sessions.push(session);
		}
		return { id: session.id, url: session.url };
	});
	mocks.stripe.checkout.sessions.retrieve.mockImplementation(async (id: string) => sessions.find((session) => session.id === id));
	mocks.stripe.prices.retrieve.mockImplementation(async (id: string) => ({ id, type: 'one_time' }));
}

async function reset(): Promise<void> {
	await wipeTables(TABLES);
	resetStripe();
	Object.assign(mocks.env, { APP_URL: 'https://app.example', STRIPE_TEST_PRODUCT: 'price_test', TEST_CHECKOUT_OPERATOR_EMAIL: OPERATOR });
}

beforeEach(reset);

const owner = (overrides: Partial<SessionUser> = {}): SessionUser => ({ id: 'user-1', email: OPERATOR, displayName: 'Owner', plan: 'free', orgId: 'org-1', orgName: 'Org', orgRole: 'owner', ...overrides });
const seedOrg = (values: Partial<typeof organizations.$inferInsert> = {}) => testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', ...values });
const attemptRows = () => testDb().db.select().from(stripeCheckoutAttempts).orderBy(stripeCheckoutAttempts.attemptId);
const storedCustomer = async (id: string) => (await testDb().db.select().from(organizations).where(eq(organizations.id, id)).get())?.stripeCustomerId;
const sessionParams = () => mocks.stripe.checkout.sessions.create.mock.calls.at(-1)![0];
const failureOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a rejection'); }, (error: Error) => error);
const nothingSent = () => {
	expect(mocks.stripe.customers.create).not.toHaveBeenCalled();
	expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
};

const attemptIdArb = fc.stringMatching(/^[A-Za-z0-9_-]{8,128}$/);
const productArb = fc.constantFrom('hosted', 'lifetime', ...PURCHASABLE.map((bundle) => bundle.id));
const startCheckout = (orgId: string, product: string, attemptId?: string) =>
	product === 'hosted' || product === 'lifetime'
		? createPlanCheckout(orgId, owner({ orgId }), product, attemptId)
		: createCreditCheckout(orgId, owner({ orgId }), product, attemptId);

test('every concurrent checkout of an org gets the one customer stored for it, and the next one creates none', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 5 }).chain((count) => fc.record({ count: fc.constant(count), order: fc.shuffledSubarray([...Array(count).keys()], { minLength: count }) })), fc.emailAddress(), fc.string({ minLength: 1 }), async ({ count, order }, email, orgName) => {
			await reset();
			await seedOrg();
			await testDb().db.insert(organizations).values({ id: 'org-2', name: 'Other' });
			const waiting: ((customer: { id: string }) => void)[] = [];
			mocks.stripe.customers.create.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
			const user = owner({ email, orgName });
			const calls = Array.from({ length: count }, () => getOrCreateStripeCustomer('org-1', user));
			await vi.waitFor(() => expect(waiting).toHaveLength(count));
			for (const index of order) waiting[index]({ id: `cus_${index}` });
			const ids = await Promise.all(calls);

			const stored = await storedCustomer('org-1');
			expect(stored).toMatch(/^cus_\d$/);
			expect(ids).toEqual(Array(count).fill(stored));
			expect(await getOrCreateStripeCustomer('org-1', user)).toBe(stored);
			expect(mocks.stripe.customers.create).toHaveBeenCalledTimes(count);
			for (const [params] of mocks.stripe.customers.create.mock.calls) {
				expect(params).toEqual({ name: orgName, email, metadata: { org_id: 'org-1' } });
			}
			// Stripe collapses requests that share a key: one per org, never shared between orgs.
			const keys = new Set(mocks.stripe.customers.create.mock.calls.map((call) => call[1].idempotencyKey));
			expect(keys.size).toBe(1);
			expect(await storedCustomer('org-2')).toBeNull();
			mocks.stripe.customers.create.mockResolvedValue({ id: 'cus_other' });
			await getOrCreateStripeCustomer('org-2', owner({ orgId: 'org-2' }));
			expect(keys.has(mocks.stripe.customers.create.mock.calls.at(-1)![1].idempotencyKey)).toBe(false);
		})
	);
});

test('no customer is handed out for an org that is missing or vanishes while Stripe answers', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^cus_[A-Za-z0-9]{1,16}$/), fc.boolean(), async (customer, vanishes) => {
			await reset();
			if (vanishes) await seedOrg();
			mocks.stripe.customers.create.mockReset().mockImplementation(async () => {
				await testDb().db.delete(organizations);
				return { id: customer };
			});
			await expect(getOrCreateStripeCustomer('org-1', owner())).rejects.toThrow('org not found');
			expect(mocks.stripe.customers.create).toHaveBeenCalledTimes(vanishes ? 1 : 0);
		}),
		{ numRuns: 100 }
	);
});

test('only an owner can reach Stripe', async () => {
	const calls = [
		(user: SessionUser) => getOrCreateStripeCustomer('org-1', user),
		(user: SessionUser) => createPlanCheckout('org-1', user, 'hosted'),
		(user: SessionUser) => createPlanCheckout('org-1', user, 'lifetime'),
		(user: SessionUser) => createCreditCheckout('org-1', user, PURCHASABLE[0].id),
		(user: SessionUser) => createTestCheckout('org-1', user)
	];
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('admin', 'member'), fc.constantFrom(...calls), fc.emailAddress(), async (orgRole, call, email) => {
			await reset();
			await seedOrg();
			await expect(call(owner({ orgRole: orgRole as SessionUser['orgRole'], email }))).rejects.toMatchObject({ status: 403 });
			nothingSent();
			expect(await attemptRows()).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

const planStateArb = fc.record({
	plan: fc.constantFrom('free', 'hosted', 'lifetime'),
	subscribed: fc.boolean(),
	status: fc.constantFrom('active', 'trialing', 'past_due', 'canceled', 'unpaid', 'incomplete', null),
	cancelPending: fc.boolean(),
	entitlement: fc.constantFrom(null, 'active', 'released'),
	soldOut: fc.boolean()
});

test('a plan is sold exactly when the org does not already hold it and a slot is left, at the published price', async () => {
	await fc.assert(
		fc.asyncProperty(planStateArb, fc.constantFrom('hosted' as const, 'lifetime' as const), async (state, plan) => {
			await reset();
			await seedOrg({ plan: state.plan, stripeSubscriptionId: state.subscribed ? 'sub_1' : null, stripeSubscriptionStatus: state.status, stripeSubscriptionCancelAtPeriodEnd: state.cancelPending ? 1 : 0 });
			if (state.entitlement) await testDb().db.insert(stripeLifetimeEntitlements).values({ orgId: 'org-1', slot: 1, checkoutSessionId: 'cs_old', status: state.entitlement });
			if (state.soldOut) {
				await testDb().db.insert(organizations).values({ id: 'org-2', name: 'Other' });
				await testDb().db.update(stripeLifetimeSlots).set({ activeOrgId: 'org-2' });
			}
			const subscribed = state.subscribed && isActiveSubscriptionStatus(state.status);
			const owns = state.plan === 'lifetime' || state.entitlement === 'active';
			const refusal =
				plan === 'hosted'
					? subscribed ? 'already has a hosted subscription' : owns ? 'already has the lifetime plan' : null
					: subscribed && !state.cancelPending ? 'already has an active hosted subscription' : owns ? 'already has the lifetime plan' : state.soldOut ? 'sold out' : null;

			if (refusal) {
				const error = await failureOf(createPlanCheckout('org-1', owner(), plan));
				expect(error.message).toContain(refusal);
				expect(checkoutRejectionMessage(error)).toEqual(expect.any(String));
				nothingSent();
			} else {
				expect(await createPlanCheckout('org-1', owner(), plan)).toBe(sessions[0].url);
				const metadata = { org_id: 'org-1', product: plan };
				expect(sessionParams()).toMatchObject({
					mode: plan === 'hosted' ? 'subscription' : 'payment',
					customer: await storedCustomer('org-1'),
					client_reference_id: 'org-1',
					metadata,
					line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: PLAN_PRICES[plan].cents, product_data: { name: PLAN_PRICES[plan].name } } }],
					billing_address_collection: 'required',
					tax_id_collection: { enabled: true },
					customer_update: { name: 'auto', address: 'auto' }
				});
				expect(sessionParams().line_items[0].price_data.recurring).toEqual(plan === 'hosted' ? { interval: 'month' } : undefined);
				// A renewal grants what the subscription itself declares.
				expect(sessionParams().subscription_data).toEqual(plan === 'hosted' ? { metadata: { ...metadata, [INCLUDED_CREDITS_METADATA_KEY]: String(HOSTED_INCLUDED_CREDITS) } } : undefined);
				expect(sessionParams().payment_intent_data).toBeUndefined();
			}
		})
	);
});

test('each reason a purchase is refused gets its own explanation', async () => {
	const subscribed = { plan: 'hosted', stripeSubscriptionId: 'sub_1', stripeSubscriptionStatus: 'active' };
	const refusals = [
		{ org: {}, product: HIDDEN[0].id },
		{ org: { plan: 'lifetime' }, product: PURCHASABLE[0].id },
		{ org: subscribed, product: 'hosted' },
		{ org: subscribed, product: 'lifetime' },
		{ org: { plan: 'lifetime' }, product: 'lifetime' },
		{ org: {}, product: 'lifetime', soldOut: true }
	];
	const explain = async ({ org, product, soldOut }: (typeof refusals)[number]) => {
		await reset();
		await seedOrg(org);
		if (soldOut) {
			await testDb().db.insert(organizations).values({ id: 'org-2', name: 'Other' });
			await testDb().db.update(stripeLifetimeSlots).set({ activeOrgId: 'org-2' });
		}
		const shown = checkoutRejectionMessage(await failureOf(startCheckout('org-1', product, undefined)));
		expect(shown).toEqual(expect.any(String));
		return shown;
	};
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(fc.nat(refusals.length - 1), { minLength: 2, maxLength: 2 }), async ([one, other]) => {
			expect(await explain(refusals[one])).not.toBe(await explain(refusals[other]));
		}),
		{ numRuns: 100 }
	);
});

test('a bundle is sold at its own price and size; a hidden one only resumes, and an unmetered org buys none', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...CREDIT_BUNDLES), fc.boolean(), fc.constantFrom('free', 'hosted', 'lifetime'), attemptIdArb, async (bundle, started, plan, attemptId) => {
			await reset();
			await seedOrg({ plan });
			if (started) {
				sessions.push({ id: 'cs_old', url: 'https://checkout.stripe.com/c/pay/cs_old', status: 'open', key: 'old-key' });
				await testDb().db.insert(stripeCheckoutAttempts).values({ attemptId, orgId: 'org-1', product: bundle.id, idempotencyKey: 'old-key', stripeSessionId: 'cs_old', status: 'open' });
			}
			const before = await attemptRows();
			const refusal = !started && bundle.hiddenFromPurchase ? 'not available for purchase' : plan === 'lifetime' ? 'unlimited' : null;

			if (refusal) {
				const error = await failureOf(createCreditCheckout('org-1', owner(), bundle.id, attemptId));
				expect(error.message).toContain(refusal);
				expect(checkoutRejectionMessage(error)).toEqual(expect.any(String));
				nothingSent();
				expect(await attemptRows()).toEqual(before);
			} else {
				const url = await createCreditCheckout('org-1', owner(), bundle.id, attemptId);
				if (started) {
					expect(url).toBe(sessions[0].url);
					expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
				} else {
					expect(url).toBe(sessions[0].url);
					expect(sessionParams()).toMatchObject({
						mode: 'payment',
						customer: await storedCustomer('org-1'),
						client_reference_id: 'org-1',
						metadata: { org_id: 'org-1', bundle: bundle.id, credits: String(bundle.credits) },
						line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: bundle.priceCents, product_data: { name: `Moderaty: ${bundle.label}` } } }],
						// The card is saved so auto top-up can charge it later.
						payment_intent_data: { setup_future_usage: 'off_session' },
						billing_address_collection: 'required',
						tax_id_collection: { enabled: true },
						customer_update: { name: 'auto', address: 'auto' }
					});
				}
			}
		})
	);
	expect(HIDDEN.length).toBeGreaterThan(0);
	await seedOrg().onConflictDoNothing();
	await expect(createCreditCheckout('org-1', owner(), 'credits_unknown')).rejects.toThrow('unknown credit bundle');
});

const stepArb = fc.record({
	kind: fc.constantFrom('start' as const, 'start' as const, 'start' as const, 'stripe-down' as const, 'complete' as const, 'expire' as const, 'fulfill' as const),
	attempt: fc.nat(1),
	// A second org or product on the same id must be refused.
	org: fc.constantFrom('org-1', 'org-1', 'org-1', 'org-2'),
	otherProduct: fc.option(productArb, { nil: undefined, freq: 4 })
});

test('an attempt id is one purchase: retries reuse the open session or the key, expiry renews it, completion ends it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(attemptIdArb, { minLength: 2, maxLength: 2 }), fc.tuple(productArb, productArb), fc.array(stepArb, { minLength: 1, maxLength: 12 }), async (ids, products, steps) => {
			await reset();
			await seedOrg();
			await testDb().db.insert(organizations).values({ id: 'org-2', name: 'Other' });
			type Attempt = { org: string; product: string; session: ProviderSession | null; unsentKey: string | null; fulfilled: boolean };
			const model = new Map<string, Attempt>();
			const seenKeys = new Set<string>();

			for (const step of steps) {
				const id = ids[step.attempt];
				const attempt = model.get(id);
				if (step.kind === 'complete' || step.kind === 'expire') {
					if (attempt?.session) attempt.session.status = step.kind === 'complete' ? 'complete' : 'expired';
				} else if (step.kind === 'fulfill') {
					await markCheckoutAttemptFulfilled(attempt?.session?.id ?? 'cs_unknown');
					if (attempt?.session) attempt.fulfilled = true;
				} else {
					const org = step.org;
					const product = step.otherProduct ?? attempt?.product ?? products[step.attempt];
					const create = mocks.stripe.checkout.sessions.create;
					const sent = create.mock.calls.length;
					stripeDown = step.kind === 'stripe-down';
					const outcome = await startCheckout(org, product, id).then((url) => ({ url }), (error: Error) => ({ error: error.message }));
					const answered = create.mock.calls.length > sent;
					stripeDown = false;

					if (attempt && (attempt.org !== org || attempt.product !== product)) {
						expect(outcome).toEqual({ error: expect.stringContaining('does not belong') });
						expect(answered).toBe(false);
					} else if (attempt && (attempt.fulfilled || attempt.session?.status === 'complete')) {
						expect(outcome).toEqual({ error: expect.stringContaining('already completed') });
						expect(answered).toBe(false);
					} else if (attempt?.session?.status === 'open') {
						expect(outcome).toEqual({ url: attempt.session.url });
						expect(answered).toBe(false);
					} else {
						const current: Attempt = attempt ?? { org, product, session: null, unsentKey: null, fulfilled: false };
						model.set(id, current);
						expect(answered).toBe(true);
						const key: string = create.mock.calls.at(-1)![1].idempotencyKey;
						// A request Stripe may already have seen is repeated under its key; anything else is new.
						if (current.unsentKey) expect(key).toBe(current.unsentKey);
						else expect(seenKeys.has(key)).toBe(false);
						seenKeys.add(key);
						current.session = null;
						if (step.kind === 'stripe-down') {
							expect(outcome).toEqual({ error: 'stripe is down' });
							current.unsentKey = key;
						} else {
							current.unsentKey = null;
							current.session = sessions.at(-1)!;
							expect(outcome).toEqual({ url: current.session.url });
						}
					}
				}
				expect((await attemptRows()).map((row) => [row.attemptId, row.orgId, row.product, row.stripeSessionId, row.status])).toEqual(
					[...model.entries()]
						.sort(([a], [b]) => (a < b ? -1 : 1))
						.map(([attemptId, a]) => [attemptId, a.org, a.product, a.session?.id ?? null, a.fulfilled ? 'fulfilled' : a.session ? 'open' : 'expired'])
				);
			}
		})
	);
});

test('a checkout without an attempt id is a purchase of its own, and a malformed id stores nothing', async () => {
	const malformed = fc.oneof(
		fc.stringMatching(/^[A-Za-z0-9_-]{1,7}$/),
		fc.stringMatching(/^[A-Za-z0-9_-]{129,140}$/),
		fc.tuple(attemptIdArb, fc.constantFrom(' ', '.', ':', '/', 'é', '\n')).map(([id, bad]) => `${id.slice(0, 20)}${bad}`)
	);
	await fc.assert(
		fc.asyncProperty(productArb, fc.constantFrom(undefined, ''), malformed, async (product, blank, bad) => {
			await reset();
			await seedOrg();
			await expect(startCheckout('org-1', product, bad)).rejects.toThrow('checkout attempt id is invalid');
			nothingSent();
			expect(await attemptRows()).toEqual([]);
			expect(await startCheckout('org-1', product, blank)).not.toBe(await startCheckout('org-1', product, blank));
			expect(await attemptRows()).toHaveLength(2);
		})
	);
});

test('a Stripe answer that names no usable session fails and changes nothing', async () => {
	const unusable = fc.oneof(fc.constant(undefined), fc.constant(''), fc.constant(null), fc.integer());
	await fc.assert(
		fc.asyncProperty(productArb, fc.constantFrom('id', 'url'), unusable, fc.constantFrom('wrong id', 'no url', 'unknown status'), async (product, field, value, broken) => {
			await reset();
			await seedOrg();
			mocks.stripe.checkout.sessions.create.mockResolvedValueOnce({ id: 'cs_bad', url: 'https://checkout.stripe.com/c/pay/cs_bad', [field]: value });
			await expect(startCheckout('org-1', product, 'attempt-bad')).rejects.toThrow(/Checkout/);
			expect((await attemptRows())[0]).toMatchObject({ status: 'expired', stripeSessionId: null });

			await startCheckout('org-1', product, 'attempt-open');
			const before = await attemptRows();
			const session = sessions.at(-1)!;
			mocks.stripe.checkout.sessions.retrieve.mockResolvedValue(
				broken === 'wrong id' ? { ...session, id: 'cs_someone_else' } : broken === 'no url' ? { ...session, url: null } : { ...session, status: 'paused' }
			);
			const sent = mocks.stripe.checkout.sessions.create.mock.calls.length;
			await expect(startCheckout('org-1', product, 'attempt-open')).rejects.toThrow(/Checkout Session/);
			expect(mocks.stripe.checkout.sessions.create).toHaveBeenCalledTimes(sent);
			expect(await attemptRows()).toEqual(before);
		})
	);
});

const creators = [
	() => createPlanCheckout('org-1', owner(), 'hosted'),
	() => createCreditCheckout('org-1', owner(), PURCHASABLE[0].id),
	() => createTestCheckout('org-1', owner())
];

test('Stripe redirects back to the pages at the root of APP_URL, and any other APP_URL stores nothing', async () => {
	const invalid = fc.oneof(
		fc.constantFrom(undefined, ''),
		fc.domain(),
		fc.domain().map((host) => `//${host}/usage`),
		fc.tuple(fc.constantFrom('ftp:', 'file:', 'ws:', 'javascript:', 'mailto:'), fc.domain()).map(([scheme, host]) => `${scheme}//${host}`)
	);
	await fc.assert(
		fc.asyncProperty(fc.webUrl({ validSchemes: ['http', 'https'], withQueryParameters: true, withFragments: true }), invalid, fc.nat(2), async (appUrl, bad, which) => {
			await reset();
			await seedOrg();
			mocks.env.APP_URL = bad;
			await expect(creators[which]()).rejects.toThrow('APP_URL');
			nothingSent();
			expect(await attemptRows()).toEqual([]);

			mocks.env.APP_URL = appUrl;
			await creators[which]();
			const { origin } = new URL(appUrl);
			expect(sessionParams()).toMatchObject({ success_url: `${origin}/usage/success?session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${origin}/usage` });
		})
	);
});

const emailArb = fc.emailAddress();
const recased = (email: string) => fc.array(fc.boolean(), { minLength: email.length, maxLength: email.length }).map((upper) => [...email].map((char, i) => (upper[i] ? char.toUpperCase() : char.toLowerCase())).join(''));

test('the test checkout serves only the configured operator, whatever the letter case', async () => {
	await fc.assert(
		fc.asyncProperty(
			emailArb.chain((email) => fc.record({ email: recased(email), configured: fc.oneof(recased(email), emailArb, fc.constantFrom(undefined, '')) })),
			async ({ email, configured }) => {
				await reset();
				await seedOrg();
				mocks.env.TEST_CHECKOUT_OPERATOR_EMAIL = configured;
				const user = owner({ email });
				const allowed = !!configured && configured.toLowerCase() === email.toLowerCase();
				expect(isTestCheckoutOperator(user)).toBe(allowed);
				if (allowed) {
					expect(await createTestCheckout('org-1', user)).toBe(sessions[0].url);
				} else {
					await expect(createTestCheckout('org-1', user)).rejects.toMatchObject({ status: 403 });
					nothingSent();
					expect(mocks.stripe.prices.retrieve).not.toHaveBeenCalled();
					expect(await attemptRows()).toEqual([]);
				}
			}
		)
	);
});

const tail = fc.stringMatching(/^[A-Za-z0-9]{1,12}$/);
const testProductArb = fc.record({
	configured: fc.constantFrom('price', 'default price', 'listed price', 'gone', 'not an id', 'unset', 'stripe error'),
	tail,
	recurring: fc.boolean(),
	expanded: fc.boolean(),
	// Active prices of a product without a default, and archived ones Stripe must not return.
	active: fc.nat(3),
	archived: fc.nat(2),
	viaProduct: fc.boolean(),
	plan: fc.constantFrom('free', 'hosted', 'lifetime')
});

test('STRIPE_TEST_PRODUCT resolves to one price that decides the mode; a bad setting fails before anything is stored', async () => {
	await fc.assert(
		fc.asyncProperty(testProductArb, async (setup) => {
			await reset();
			await seedOrg({ plan: setup.plan });
			const priceId = `price_${setup.tail}`;
			const productId = `prod_${setup.tail}`;
			const { configured } = setup;
			mocks.env.STRIPE_TEST_PRODUCT = {
				price: priceId, 'default price': productId, 'listed price': productId,
				gone: setup.viaProduct ? productId : priceId, 'not an id': `sku_${setup.tail}`,
				unset: undefined, 'stripe error': setup.viaProduct ? productId : priceId
			}[configured];
			const prices = [
				...Array.from({ length: setup.archived }, (_, i) => ({ id: `price_old${i}`, active: false })),
				...Array.from({ length: setup.active }, (_, i) => ({ id: `${priceId}_${i}`, active: true }))
			];
			const lookupFails = (error: object) => {
				mocks.stripe.prices.retrieve.mockRejectedValue(error);
				mocks.stripe.products.retrieve.mockRejectedValue(error);
			};
			mocks.stripe.prices.retrieve.mockImplementation(async (id: string) => ({ id, type: setup.recurring ? 'recurring' : 'one_time' }));
			mocks.stripe.products.retrieve.mockImplementation(async (id: string) => {
				expect(id).toBe(productId);
				return { id, default_price: configured === 'default price' ? (setup.expanded ? { id: priceId } : priceId) : null };
			});
			mocks.stripe.prices.list.mockImplementation(async (query: { product: string; active?: boolean; limit: number }) => ({
				data: query.product === productId ? prices.filter((price) => query.active === undefined || price.active === query.active).slice(0, query.limit) : []
			}));
			if (configured === 'gone') lookupFails(Object.assign(new Error('No such object'), { code: 'resource_missing' }));
			if (configured === 'stripe error') lookupFails(Object.assign(new Error('rate limited'), { code: 'rate_limit' }));

			const resolved = configured === 'price' || configured === 'default price' ? priceId : configured === 'listed price' && setup.active === 1 ? `${priceId}_0` : null;
			if (!resolved) {
				const error = await failureOf(createTestCheckout('org-1', owner()));
				if (configured === 'stripe error') {
					expect(error.message).toBe('rate limited');
					expect(checkoutRejectionMessage(error)).toBeNull();
				} else {
					expect(error.message).toMatch(/^STRIPE_TEST_PRODUCT/);
					const shown = checkoutRejectionMessage(error);
					if (configured === 'unset') expect(shown).toBeNull();
					else expect(shown).not.toContain('STRIPE_TEST_PRODUCT');
					if (configured !== 'unset') expect(shown).toContain('misconfigured');
				}
				nothingSent();
				expect(await attemptRows()).toEqual([]);
			} else {
				expect(await createTestCheckout('org-1', owner())).toBe(sessions[0].url);
				const metadata = { org_id: 'org-1', product: 'test' };
				const params = sessionParams();
				expect(params).toMatchObject({
					mode: setup.recurring ? 'subscription' : 'payment',
					customer: await storedCustomer('org-1'),
					client_reference_id: 'org-1',
					metadata,
					line_items: [{ price: resolved, quantity: 1 }]
				});
				// A subscription is tagged so it is never taken for the hosted plan; a payment saves the card.
				expect(params.subscription_data).toEqual(setup.recurring ? { metadata } : undefined);
				expect(params.payment_intent_data).toEqual(setup.recurring ? undefined : { setup_future_usage: 'off_session' });
				// A smoke test is not a sale: no fiscal data is collected.
				expect(params).not.toHaveProperty('billing_address_collection');
				expect(params).not.toHaveProperty('tax_id_collection');
				// The session is opened under the attempt's own key, so a retry after a lost answer gets the same one.
				expect((await attemptRows())[0]).toMatchObject({ product: 'test', status: 'open', stripeSessionId: sessions[0].id, idempotencyKey: sessions[0].key });
			}
		})
	);
});

test('the buyer is told only about known refusals, never the detail behind them', () => {
	fc.assert(
		fc.property(fc.string().filter((message) => !message.startsWith('STRIPE_TEST_PRODUCT')), fc.string({ minLength: 1 }), fc.anything(), (message, detail, thrown) => {
			expect(checkoutRejectionMessage(new Error(message))).toBeNull();
			if (!(thrown instanceof Error)) expect(checkoutRejectionMessage(thrown)).toBeNull();
			const shown = checkoutRejectionMessage(new Error(`STRIPE_TEST_PRODUCT ${detail}`));
			if (detail !== 'is not configured') expect(shown).toBe(checkoutRejectionMessage(new Error('STRIPE_TEST_PRODUCT other')));
		})
	);
});
