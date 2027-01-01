import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { TEST_OWNER, postForm, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { creditTransactions, organizations, stripeAutoTopupRecoveries, stripeCheckoutAttempts, stripeLifetimeSlots, stripeSubscriptionPeriods } from '$lib/server/db/schema';
import type { SessionUser } from '$lib/server/session';
import '$lib/server/testarbitraries';
import { encrypt } from '$lib/server/crypto';
import { claimLifetimeSlot } from '$lib/server/billing/entitlements';
import { LIFETIME_SLOT_LIMIT } from '$lib/server/billing/plans';
import { AUTO_TOPUP_CONSENT_TEXT, LEGAL_VERSION } from '$lib/server/legal';
import { bundleById } from '$lib/server/stripe/bundles';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	sessionsCreate: vi.fn(),
	customersCreate: vi.fn(),
	pricesRetrieve: vi.fn(),
	portalCreate: vi.fn(),
	paymentMethodsRetrieve: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/stripe/client', () => ({
	getStripe: () => ({
		checkout: { sessions: { create: mocks.sessionsCreate } },
		prices: { retrieve: mocks.pricesRetrieve },
		customers: { create: mocks.customersCreate },
		billingPortal: { sessions: { create: mocks.portalCreate } },
		paymentMethods: { retrieve: mocks.paymentMethodsRetrieve }
	})
}));

import { render } from 'svelte/server';

import Page from './+page.svelte';
import { actions, load } from './+page.server';

const TABLES = ['organizations', 'credit_transactions', 'stripe_events', 'stripe_checkout_attempts', 'stripe_lifetime_entitlements', 'stripe_lifetime_slots', 'stripe_pending_reversals', 'stripe_dispute_reversals', 'stripe_auto_topup_recoveries', 'stripe_subscription_periods'];

setupTestDb(TABLES);

const OWNER: SessionUser = TEST_OWNER;
// The test checkout is gated to this address; TEST_OWNER's is deliberately not it.
const OPERATOR: SessionUser = { ...TEST_OWNER, email: 'operator@example.com' };
const MEMBER_ROLES = ['admin', 'member'] as const;
const DAY = 24 * 60 * 60 * 1000;
const CHECKOUT_URL = 'https://checkout.stripe.com/pay/test';
const PORTAL_URL = 'https://billing.stripe.com/p/session/test';
const BUNDLES = ['credits_500', 'credits_2000'] as const;

const logs: { error: ReturnType<typeof vi.spyOn>; info: ReturnType<typeof vi.spyOn> } = {} as never;
const logged = () => [...logs.error.mock.calls, ...logs.info.mock.calls].map((args: unknown[]) => args.join(' ')).join('\n');

async function fresh(): Promise<void> {
	vi.restoreAllMocks();
	await wipeTables(TABLES);
	for (const key of Object.keys(mocks.env)) delete mocks.env[key];
	Object.assign(mocks.env, {
		APP_URL: 'http://localhost:5173',
		ENCRYPTION_KEY: 'test-encryption-key',
		UNLIMITED_ACCESS_EMAILS: '',
		MODERATY_DEPLOYMENT: 'self-hosted',
		STRIPE_SECRET_KEY: 'sk_test',
		STRIPE_TEST_PRODUCT: 'price_test',
		TEST_CHECKOUT_OPERATOR_EMAIL: OPERATOR.email
	});
	mocks.sessionsCreate.mockReset().mockResolvedValue({ id: 'cs_new', url: CHECKOUT_URL });
	mocks.customersCreate.mockReset().mockResolvedValue({ id: 'cus_new' });
	mocks.pricesRetrieve.mockReset().mockImplementation(async (id: string) => ({ id, active: true, currency: 'usd', type: 'one_time', unit_amount: 100 }));
	mocks.portalCreate.mockReset().mockResolvedValue({ url: PORTAL_URL });
	mocks.paymentMethodsRetrieve.mockReset().mockResolvedValue({ id: 'pm_1', type: 'card', card: { brand: 'visa', last4: '4242' } });
	logs.error = vi.spyOn(console, 'error').mockImplementation(() => {});
	logs.info = vi.spyOn(console, 'info').mockImplementation(() => {});
}

beforeEach(fresh);
afterEach(() => vi.restoreAllMocks());

async function seedOrg(values: Partial<typeof organizations.$inferInsert> = {}): Promise<void> {
	await testDb().db.insert(organizations).values({ id: 'org-1', name: 'One', creditsRemaining: 0, ...values });
}

const orgRow = async () => (await testDb().db.select().from(organizations).where(eq(organizations.id, 'org-1')).get())!;
const noCheckout = async () => {
	expect(mocks.sessionsCreate).not.toHaveBeenCalled();
	expect(await testDb().db.select().from(stripeCheckoutAttempts)).toEqual([]);
};

async function seedOtherOrg(id: string): Promise<void> {
	await testDb().db.insert(organizations).values({ id, name: id });
}

/** Another org holds every lifetime slot. */
async function sellOut(): Promise<void> {
	await seedOtherOrg('org-other');
	await testDb().db.update(stripeLifetimeSlots).set({ activeOrgId: 'org-other' });
}

type ActionName = keyof typeof actions;

/** Runs a form action; redirects and HTTP errors come back as their status. */
async function submit(action: ActionName, fields: Record<string, string>, user: SessionUser | null = OWNER): Promise<{ status: number; location?: string; ok?: boolean; error?: string }> {
	try {
		const result = (await actions[action]!({ request: postForm(fields), locals: { user } } as never)) as { status?: number; data?: { error: string }; ok?: boolean };
		return { status: result.status ?? 200, ok: result.ok, error: result.data?.error };
	} catch (thrown) {
		const { status, location } = thrown as { status: number; location?: string };
		if (typeof status !== 'number') throw thrown;
		return { status, location };
	}
}

async function loadData(user: SessionUser = OWNER) {
	return (await load({ locals: { user } } as never)) as NonNullable<Exclude<Awaited<ReturnType<typeof load>>, void>>;
}

const renderBody = (data: unknown) => render(Page, { props: { data, form: null } as never }).body;

const attributes = (tag: string): Record<string, string> =>
	Object.fromEntries([...tag.replace(/^<\w+/, '').matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((m) => [m[1], m[2] ?? '']));

/** Every form the page renders, filled in as a user who ticks each box would submit it. */
function formsOf(body: string) {
	return [...body.matchAll(/<form\b[^>]*action="\?\/(\w+)"[^>]*>([\s\S]*?)<\/form>/g)].map(([, action, inner]) => {
		const fields: Record<string, string> = {};
		for (const [tag] of inner.matchAll(/<input\b[^>]*>/g)) {
			const input = attributes(tag);
			fields[input.name] = input.type === 'checkbox' ? 'on' : input.value;
		}
		const select = inner.match(/<select\b[^>]*name="(\w+)"[^>]*>([\s\S]*?)<\/select>/);
		if (select) {
			const options = [...select[2].matchAll(/<option\b[^>]*>/g)].map(([tag]) => attributes(tag));
			fields[select[1]] = (options.find((o) => 'selected' in o && o.value) ?? options.find((o) => o.value))!.value;
		}
		const button = attributes(inner.match(/<button\b[^>]*>/)![0]);
		const text = inner.match(/<button\b[^>]*>([\s\S]*?)<\/button>/)![1];
		return { action: action as ActionName, fields, disabled: 'disabled' in button, text };
	});
}

const stateArb = fc
	.record({
		plan: fc.constantFrom('free', 'hosted', 'lifetime'),
		credits: fc.constantFrom(null, 0, 40),
		subscription: fc.constantFrom('none', 'live', 'canceling', 'ended'),
		enabled: fc.constantFrom(null, 0, 1),
		state: fc.constantFrom(null, 'idle', 'in_flight', 'disabled'),
		bundle: fc.constantFrom(null, ...BUNDLES, 'credits_100'),
		claimed: fc.boolean(),
		paused: fc.boolean(),
		recovery: fc.constantFrom('none', 'pending', 'failed', 'resolved'),
		card: fc.boolean(),
		key: fc.constantFrom('none', 'corrupt', 'valid'),
		stripe: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
		product: fc.boolean(),
		soldOut: fc.boolean()
	})
	.map((s) => ({
		...s,
		// A hosted plan always has a subscription running; a free org never has a live one.
		subscription: s.plan === 'hosted' ? (s.subscription === 'canceling' ? 'canceling' : 'live') : s.plan === 'free' ? (s.subscription === 'none' ? 'none' : 'ended') : s.subscription,
		enabled: s.paused ? 0 : s.enabled,
		state: s.paused ? 'disabled' : s.state
	}));

type OrgState = typeof stateArb extends fc.Arbitrary<infer T> ? T : never;

const ATTEMPT = '2026-09-30T10:00:00.000Z';
const PAUSED_AT = '2026-09-30T13:10:00.000Z';
const PERIOD_END = '2027-03-19T12:00:00.000Z';

async function seedState(s: OrgState): Promise<void> {
	if (!s.stripe) delete mocks.env.STRIPE_SECRET_KEY;
	if (!s.product) delete mocks.env.STRIPE_TEST_PRODUCT;
	await seedOrg({
		plan: s.plan,
		creditsRemaining: s.credits,
		stripeSubscriptionId: s.subscription === 'none' ? null : 'sub_1',
		stripeSubscriptionStatus: { none: null, live: 'active', canceling: 'active', ended: 'canceled' }[s.subscription],
		stripeSubscriptionCancelAtPeriodEnd: s.subscription === 'canceling' ? 1 : 0,
		stripeSubscriptionPeriodEnd: s.subscription === 'none' ? null : PERIOD_END,
		autoTopupEnabled: s.enabled,
		autoTopupState: s.state,
		autoTopupBundle: s.bundle,
		autoTopupAttemptAt: s.claimed || s.state === 'in_flight' ? ATTEMPT : null,
		autoTopupPauseReason: s.paused ? 'refund' : null,
		autoTopupPausedAt: s.paused ? PAUSED_AT : null,
		stripeDefaultPmId: s.card ? 'pm_1' : null,
		openaiKeyEnc: s.key === 'none' ? null : s.key === 'corrupt' ? 'ENC:not-real' : encrypt('sk-live')
	});
	if (s.recovery !== 'none') {
		await testDb().db.insert(stripeAutoTopupRecoveries).values({
			orgId: 'org-1', attemptAt: '2026-09-01T00:00:00.000Z', paymentIntentId: 'pi_private',
			lastError: s.recovery === 'failed' ? 'refund_or_cancellation_failed' : null,
			resolvedAt: s.recovery === 'resolved' ? PAUSED_AT : null
		});
	}
	if (s.soldOut) await sellOut();
}

const unresolved = (s: OrgState) => s.recovery === 'pending' || s.recovery === 'failed';

test('the page offers an owner exactly the forms the billing state allows, and the server accepts what it offers', async () => {
	await fc.assert(
		fc.asyncProperty(stateArb, fc.constantFrom(OWNER, OPERATOR), async (s, user) => {
			await fresh();
			await seedState(s);
			const body = renderBody(await loadData(user));
			const forms = formsOf(body);

			const lifetime = s.plan === 'lifetime';
			const on = s.enabled === 1;
			const offered = forms.map((f) => `${f.action}:${f.fields.plan ?? (f.action === 'buy' ? f.fields.bundle : f.action === 'setAutoTopup' ? (f.fields.threshold === undefined ? 'disable' : 'save') : '')}`);
			const expected = [
				...(s.stripe && s.plan === 'free' ? ['buyPlan:hosted'] : []),
				...(s.stripe && !s.soldOut && (s.plan === 'free' || (s.plan === 'hosted' && s.subscription === 'canceling')) ? ['buyPlan:lifetime'] : []),
				...(s.stripe ? ['manageCards:', ...(s.plan === 'hosted' ? ['manageCards:'] : [])] : []),
				...(s.stripe && !lifetime ? BUNDLES.map((id) => `buy:${id}`) : []),
				...(s.stripe && s.product && user === OPERATOR ? ['buyTest:'] : []),
				...(!lifetime ? ['setAutoTopup:save'] : []),
				...(on ? ['setAutoTopup:disable'] : [])
			];
			expect(offered.sort()).toEqual(expected.sort());

			for (const form of forms) {
				if (form.action === 'buy') {
					const bundle = bundleById(form.fields.bundle);
					expect(form.text).toContain(bundle.label);
					expect(form.text).toContain(`${bundle.discountPercent}%`);
				}
				const save = form.action === 'setAutoTopup' && form.fields.threshold !== undefined;
				// Only a save is held back, while an earlier payment is still being unwound.
				expect(form.disabled).toBe(save && unresolved(s));
				if (form.disabled) continue;

				await testDb().db.delete(stripeCheckoutAttempts);
				const before = await orgRow();
				const result = await submit(form.action, form.fields, user);
				const switchingMidPayment = save && (s.claimed || s.state === 'in_flight') && form.fields.bundle !== s.bundle;
				if (save && !s.stripe) expect(result.status).toBe(400);
				else if (switchingMidPayment) expect(result.status).toBe(409);
				else if (form.action === 'setAutoTopup') {
					expect(result).toMatchObject({ ok: true });
					expect((await orgRow()).autoTopupEnabled).toBe(save ? 1 : 0);
				} else expect(result).toMatchObject({ status: 303, location: form.action === 'manageCards' ? PORTAL_URL : CHECKOUT_URL });
				await testDb().db.update(organizations).set(before).where(eq(organizations.id, 'org-1'));
			}
		}),
		{ numRuns: 150 }
	);
});

test('each thing that needs the owner raises one alert, and members get no forms at all', async () => {
	await fc.assert(
		fc.asyncProperty(stateArb, fc.constantFrom(...MEMBER_ROLES, 'owner' as const), async (s, orgRole) => {
			await fresh();
			await seedState(s);
			const body = renderBody(await loadData({ ...OWNER, orgRole }));
			const metered = s.plan !== 'lifetime' && (s.plan === 'hosted' || s.credits !== null || s.subscription !== 'none');
			const outOfCredits = metered && (s.credits ?? 0) <= 0;
			const owner = orgRole === 'owner';
			const topupAlerts =
				s.plan === 'lifetime'
					? [s.key !== 'valid']
					: [
							s.enabled === 1 && !(s.stripe && (BUNDLES as readonly string[]).includes(s.bundle ?? '')),
							s.enabled === 1 && s.state === 'disabled',
							s.paused,
							unresolved(s),
							s.enabled === 1 && !s.card
						];
			// The lifetime key alert lives in the Plans card, which every owner of a lifetime org sees.
			const expected = Number(outOfCredits) + (owner ? topupAlerts.filter(Boolean).length : 0);
			expect([...body.matchAll(/role="alert"/g)]).toHaveLength(expected);
			if (!owner) expect(formsOf(body)).toEqual([]);
			if (owner && s.plan === 'lifetime') expect(body).toContain('href="/org"');
		}),
		{ numRuns: 150 }
	);
});

test('load reports the card, key, subscription and recovery state without leaking secrets', async () => {
	const paymentMethodArb = fc.oneof(
		fc.record({ type: fc.constant('card'), card: fc.record({ brand: fc.oneof(fc.stringMatching(/^[a-z]{1,8}$/), fc.constantFrom('', '   ', 'x'.repeat(33))), last4: fc.oneof(fc.stringMatching(/^\d{4}$/), fc.constantFrom('x', '123', '12345', 'abcd')) }) }),
		fc.record({ type: fc.constantFrom('link', 'sepa_debit', '') }),
		fc.constant(null)
	);
	await fc.assert(
		fc.asyncProperty(stateArb, paymentMethodArb, fc.integer({ min: 0, max: 5 }), async (s, method, claims) => {
			await fresh();
			await seedState({ ...s, soldOut: false });
			for (let i = 0; i < claims; i += 1) {
				await seedOtherOrg(`org-${i + 2}`);
				await claimLifetimeSlot({ orgId: `org-${i + 2}`, checkoutSessionId: `cs_${i}`, paymentIntentId: `pi_${i}`, chargeId: `ch_${i}` });
			}
			if (method) mocks.paymentMethodsRetrieve.mockResolvedValue({ id: 'pm_1', ...method });
			else mocks.paymentMethodsRetrieve.mockRejectedValue(new Error('resource_missing'));

			const data = await loadData();

			const card = method && 'card' in method ? method.card! : null;
			const valid = card ? card.brand.trim().length > 0 && card.brand.trim().length <= 32 && /^\d{4}$/.test(card.last4) : method !== null;
			expect(data.maintenance).toBe(false);
			expect(data.autoTopup!.hasCard).toBe(s.card);
			if (!s.card) expect(mocks.paymentMethodsRetrieve).not.toHaveBeenCalled();
			if (s.card && valid) {
				const label = data.autoTopup!.card!.label;
				const name = card ? card.brand : (method as { type: string }).type || 'unknown';
				// The card or instrument is named, capitalised, with the last four digits of a card.
				expect(label.startsWith(name.charAt(0).toUpperCase() + name.slice(1))).toBe(true);
				if (card) expect(label).toContain(card.last4);
			} else {
				expect(data.autoTopup!.card).toBeNull();
				if (s.card) expect(logged()).toContain('pm_1');
			}
			expect(data.autoTopup).toMatchObject({
				recoveryPending: unresolved(s),
				recoveryFailed: s.recovery === 'failed',
				pauseReason: s.paused ? 'refund' : null,
				pausedAt: s.paused ? PAUSED_AT : null
			});
			expect(data.billing).toMatchObject({
				plan: s.plan,
				periodEnd: s.subscription === 'none' ? null : PERIOD_END,
				cancelAtPeriodEnd: s.subscription === 'canceling',
				subscriptionLive: s.subscription === 'live' || s.subscription === 'canceling'
			});
			// A lifetime org needs a key that still decrypts; other plans only report that one is stored.
			expect(data.hasOpenAiKey).toBe(s.plan === 'lifetime' ? s.key === 'valid' : s.key !== 'none');
			expect(data.lifetimeSlots).toBe(LIFETIME_SLOT_LIMIT - claims);
			const serialized = JSON.stringify(data);
			for (const secret of ['pi_private', 'ENC:', 'sk-live', 'sk_test', (await orgRow()).openaiKeyEnc]) if (secret) expect(serialized).not.toContain(secret);
		})
	);
});

test('credits are purchased plus the live allowance, usage counts only consumption, and history lists the newest rows', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({ purchased: fc.option(fc.integer({ min: 0, max: 500 }), { nil: null }), hosted: fc.boolean(), included: fc.integer({ min: 0, max: 200 }), used: fc.integer({ min: 0, max: 200 }), current: fc.boolean() }),
			fc.array(fc.record({ reason: fc.constantFrom('purchase', 'consume', 'refund', 'dispute', 'auto_topup'), amount: fc.integer({ min: 1, max: 50 }), monthsAgo: fc.constantFrom(0, 2) }), { maxLength: 40 }),
			async (balance, entries) => {
				await fresh();
				await seedOrg({ plan: balance.hosted ? 'hosted' : 'free', creditsRemaining: balance.purchased });
				const now = Date.now();
				if (balance.included) {
					await testDb().db.insert(stripeSubscriptionPeriods).values({
						orgId: 'org-1', subscriptionId: 'sub_1', invoiceId: 'in_1', periodKey: 'k', status: 'paid',
						periodStart: new Date(now - (balance.current ? DAY : 60 * DAY)).toISOString(),
						periodEnd: new Date(now + (balance.current ? DAY : -30 * DAY)).toISOString(),
						includedCredits: balance.included, consumedCredits: Math.min(balance.used, balance.included)
					});
				}
				const rows = entries.map((e, i) => ({
					orgId: 'org-1', reason: e.reason, delta: e.reason === 'purchase' || e.reason === 'auto_topup' ? e.amount : -e.amount,
					refType: 'comment' as const, refId: `r${i}`,
					createdAt: new Date(e.monthsAgo ? now - 62 * DAY : now).toISOString()
				}));
				if (rows.length) await testDb().db.insert(creditTransactions).values(rows);

				const data = await loadData();

				const allowance = balance.current && balance.included ? balance.included - Math.min(balance.used, balance.included) : 0;
				const used = (within: number[]) => entries.filter((e) => e.reason === 'consume' && within.includes(e.monthsAgo)).reduce((sum, e) => sum + e.amount, 0);
				expect(data.summary).toEqual({ remaining: (balance.purchased ?? 0) + allowance, usedLifetime: used([0, 2]), usedThisMonth: used([0]) });
				expect(data.credits).toEqual({ purchased: balance.purchased ?? 0, allowance: balance.hosted || allowance > 0 ? allowance : null });
				const newest = [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || Number(b.refId.slice(1)) - Number(a.refId.slice(1))).slice(0, 30);
				expect(data.history.map(({ delta, reason, refType, refId, createdAt }: Record<string, unknown>) => ({ orgId: 'org-1', reason, delta, refType, refId, createdAt }))).toEqual(newest);
				for (const row of data.history) expect(row.id).toEqual(expect.any(Number));
				const body = renderBody(data);
				if (data.metered && data.credits!.allowance !== null) expect(body).toContain(`${allowance} monthly`);
				else expect(body).not.toContain('monthly credits');
			}
		)
	);
});

test('the period end is shown only while a subscription gives it meaning', async () => {
	await fc.assert(
		fc.asyncProperty(stateArb, async (s) => {
			await fresh();
			await seedState(s);
			const body = renderBody(await loadData());
			const shown = body.includes(new Date(PERIOD_END).toLocaleDateString());
			const live = s.subscription === 'live' || s.subscription === 'canceling';
			// Hosted shows it on the plan line; lifetime only for a subscription still winding down.
			expect(shown).toBe(s.plan === 'hosted' || (s.plan === 'lifetime' && live));
		})
	);
});

test('only the operator, with the test product configured, is told about the test checkout', async () => {
	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.boolean(), fc.mixedCase(fc.constant(OPERATOR.email)), async (product, operator, casing) => {
			await fresh();
			await seedOrg();
			if (!product) delete mocks.env.STRIPE_TEST_PRODUCT;
			const data = await loadData(operator ? { ...OWNER, email: casing } : OWNER);
			expect(data.testProduct).toBe(product && operator);
		})
	);
});

test('a database outage yields the maintenance page with no forms; a missing org or session is an error, never maintenance', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z0-9 ]{1,20}$/), fc.integer({ min: 0, max: 8 }), fc.boolean(), async (failure, after, known) => {
			await fresh();
			await seedOrg({ autoTopupEnabled: 1, stripeDefaultPmId: 'pm_1' });
			const client = testDb().client;
			const execute = client.execute.bind(client);
			let calls = 0;
			// The outage starts after `after` statements.
			vi.spyOn(client, 'execute').mockImplementation(((statement: never) => (calls++ >= after ? Promise.reject(new Error(`hrana ${failure}`)) : execute(statement))) as never);
			const data = known ? ((await load({ locals: { dbDown: true } } as never)) as Awaited<ReturnType<typeof loadData>>) : await loadData();
			vi.mocked(client.execute).mockRestore();
			if (data.maintenance) {
				expect(data).toMatchObject({ user: null, summary: null, credits: null });
				if (!known) expect(logged()).toContain('load failed for org org-1');
				const body = renderBody(data);
				expect([...body.matchAll(/role="alert"/g)]).toHaveLength(1);
				expect(formsOf(body)).toEqual([]);
				expect(body).not.toContain('stat-card');
			}
		})
	);
	await fresh();
	await expect(loadData()).rejects.toMatchObject({ status: 500 });
	await expect(load({ locals: { user: null } } as never)).rejects.toMatchObject({ status: 401 });
});

test('an outage on the first statement is reported as maintenance', async () => {
	await seedOrg();
	await fc.assert(
		fc.asyncProperty(fc.string({ minLength: 1, maxLength: 40 }), fc.constantFrom('member', 'admin', 'owner'), async (cause, orgRole) => {
			const down = vi.spyOn(testDb().client, 'execute').mockRejectedValue(new Error(cause));
			const data = await loadData({ ...OWNER, orgRole });
			down.mockRestore();
			expect(data.maintenance).toBe(true);
		})
	);
});

const sentinelArb = fc.stringMatching(/^secret[a-z0-9]{6}$/);

test('a failed checkout or portal call answers with a generic message and keeps the cause in the server log', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom<ActionName>('buy', 'buyPlan', 'buyTest', 'manageCards'),
			sentinelArb,
			fc.constantFrom('StripeCardError', undefined),
			fc.constantFrom('customer', 'session'),
			async (action, secret, type, where) => {
				await fresh();
				await seedOrg();
				const failure = Object.assign(new Error(`detail ${secret}`), type ? { type } : {});
				const session = action === 'manageCards' ? mocks.portalCreate : mocks.sessionsCreate;
				(where === 'customer' ? mocks.customersCreate : session).mockRejectedValue(failure);

				const result = await submit(action, { bundle: 'credits_500', plan: 'hosted' }, OPERATOR);

				// A Stripe error can be retried; anything else is our defect.
				expect(result.status).toBe(type ? 400 : 500);
				// The message names what failed.
				expect(result.error).toMatch(action === 'manageCards' ? /card manager/ : /checkout/);
				expect(result.error).not.toContain(secret);
				expect(logged()).toContain(secret);
			}
		)
	);
});

test('a purchase the org can never complete is refused with its own reason before Stripe is asked', async () => {
	const caseArb = fc.constantFrom(
		{ action: 'buy', fields: { bundle: 'credits_500' }, org: { plan: 'lifetime' }, status: 400 },
		{ action: 'buy', fields: { bundle: 'credits_100' }, org: {}, status: 400 },
		{ action: 'buy', fields: { bundle: 'credits_999' }, org: {}, status: 500 },
		{ action: 'buyPlan', fields: { plan: 'hosted' }, org: { plan: 'hosted', stripeSubscriptionId: 'sub_1', stripeSubscriptionStatus: 'active' }, status: 400 },
		{ action: 'buyPlan', fields: { plan: 'lifetime' }, org: { plan: 'hosted', stripeSubscriptionId: 'sub_1', stripeSubscriptionStatus: 'active' }, status: 400 },
		{ action: 'buyPlan', fields: { plan: 'hosted' }, org: { plan: 'lifetime' }, status: 400 },
		{ action: 'buyPlan', fields: { plan: 'lifetime' }, org: { plan: 'lifetime' }, status: 400 },
		{ action: 'buyPlan', fields: { plan: 'other' }, org: {}, status: 400 },
		{ action: 'buyTest', fields: {}, org: {}, status: 400, product: 'bogus' },
		{ action: 'buyTest', fields: {}, org: {}, status: 500, product: '' },
		{ action: 'buyPlan', fields: { plan: 'lifetime' }, org: {}, status: 400, soldOut: true }
	);
	await fc.assert(
		fc.asyncProperty(caseArb, async (c) => {
			await fresh();
			await seedOrg(c.org);
			if ('product' in c) mocks.env.STRIPE_TEST_PRODUCT = c.product;
			if ('soldOut' in c) await sellOut();
			const result = await submit(c.action as ActionName, c.fields as Record<string, string>, OPERATOR);
			expect(result.status).toBe(c.status);
			expect(result.error).toBeTruthy();
			// Neither the submitted value, env names nor ids are echoed back.
			for (const leak of ['credits_999', 'STRIPE_TEST_PRODUCT', 'sub_1']) expect(result.error).not.toContain(leak);
			await noCheckout();
			expect(mocks.customersCreate).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

test('only a signed-in owner can spend or change billing, and only the operator can run the test checkout', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom<ActionName>('buy', 'buyPlan', 'buyTest', 'setAutoTopup', 'manageCards'), fc.constantFrom(...MEMBER_ROLES, null, 'stranger' as const), async (action, who) => {
			await fresh();
			await seedOrg({ stripeCustomerId: 'cus_1', autoTopupEnabled: 1, autoTopupState: 'idle' });
			const stranger = who === 'stranger';
			// A signed-in owner who is not the operator is only barred from the test checkout.
			if (!(stranger && action !== 'buyTest')) {
				const before = await orgRow();
				const user = who === null ? null : stranger ? OWNER : { ...OPERATOR, orgRole: who };
				const result = await submit(action, { bundle: 'credits_500', plan: 'hosted', enabled: 'on', threshold: '5', consent: 'on' }, user);
				expect(result.status).toBe(who === null ? 401 : 403);
				expect(await orgRow()).toEqual(before);
				expect(mocks.portalCreate).not.toHaveBeenCalled();
				await noCheckout();
			}
		}),
		{ numRuns: 100 }
	);
});

test('the card manager opens only for a usable APP_URL and https portal, reusing or creating the org customer', async () => {
	const appUrlArb = fc.oneof(
		fc.webUrl(),
		fc.constantFrom(undefined, '', 'moderaty.example', 'ftp://moderaty.example', 'mailto:a@b.co')
	);
	const portalArb = fc.oneof(fc.constant(PORTAL_URL), fc.webUrl({ validSchemes: ['https'] }), fc.constantFrom(undefined, null, '', 'not a url', 'http://phishing.example/portal', 'javascript:alert(1)'));
	await fc.assert(
		fc.asyncProperty(appUrlArb, portalArb, fc.boolean(), async (appUrl, portal, known) => {
			await fresh();
			await seedOrg({ stripeCustomerId: known ? 'cus_known' : null });
			mocks.env.APP_URL = appUrl;
			mocks.portalCreate.mockResolvedValue({ url: portal });

			const result = await submit('manageCards', {});

			const usableApp = /^https?:\/{2}/.test(appUrl ?? '');
			if (!usableApp) {
				expect(result.status).toBe(500);
				expect(mocks.customersCreate).not.toHaveBeenCalled();
				expect(mocks.portalCreate).not.toHaveBeenCalled();
			} else {
				const customer = known ? 'cus_known' : 'cus_new';
				expect(mocks.customersCreate).toHaveBeenCalledTimes(known ? 0 : 1);
				expect(mocks.portalCreate).toHaveBeenCalledWith({ customer, return_url: new URL('/usage', appUrl).toString() });
				if (portal?.startsWith('https://')) {
					expect(result).toMatchObject({ status: 303, location: new URL(portal).toString() });
				} else {
					expect(result.status).toBe(500);
					expect(result.error).not.toContain(customer);
					expect(logged()).toContain(customer);
				}
			}
		})
	);
});

const thresholdArb = fc.oneof(
	{ weight: 4, arbitrary: fc.integer({ min: 0, max: 1_000_000 }).map(String) },
	{ weight: 2, arbitrary: fc.constantFrom('0', '1000000', '1000001', '-1', '1.5', 'abc', '', '  ', undefined) }
);

const settingsArb = fc.record({
	org: fc.record({
		plan: fc.oneof({ weight: 5, arbitrary: fc.constant('free') }, { weight: 1, arbitrary: fc.constant('lifetime') }),
		autoTopupEnabled: fc.constantFrom(null, 0, 1),
		autoTopupState: fc.constantFrom(null, 'idle', 'in_flight', 'disabled'),
		autoTopupBundle: fc.constantFrom(null, ...BUNDLES, 'credits_100'),
		autoTopupThreshold: fc.constant(77),
		autoTopupFailures: fc.integer({ min: 0, max: 3 }),
		autoTopupAttemptAt: fc.constantFrom(null, ATTEMPT),
		autoTopupSubmittedAt: fc.constantFrom(null, ATTEMPT),
		autoTopupLastAttemptAt: fc.constant(ATTEMPT),
		autoTopupPauseReason: fc.constantFrom(null, 'refund'),
		autoTopupPausedAt: fc.constantFrom(null, PAUSED_AT),
		autoTopupConsentText: fc.constant('old text'),
		autoTopupConsentVersion: fc.constant('old'),
		autoTopupConsentedBy: fc.constant('old-user'),
		autoTopupConsentedAt: fc.constant('2020-01-01T00:00:00.000Z')
	}),
	enable: fc.constantFrom(true, true, true, false),
	threshold: thresholdArb,
	bundle: fc.oneof({ weight: 5, arbitrary: fc.constantFrom(...BUNDLES) }, { weight: 1, arbitrary: fc.constantFrom('', 'credits_100', 'unknown') }),
	consent: fc.constantFrom(true, true, false),
	sentVersion: fc.constantFrom('current', 'stale'),
	recovery: fc.constantFrom(false, false, true)
});

test('saving auto top-up is accepted only when valid and consented, and writes exactly what it should', async () => {
	await fc.assert(
		fc.asyncProperty(settingsArb, async (c) => {
			await fresh();
			await seedOrg(c.org);
			if (c.recovery) await testDb().db.insert(stripeAutoTopupRecoveries).values({ orgId: 'org-1', attemptAt: '2026-09-01T00:00:00.000Z' });
			const before = await orgRow();
			const fields: Record<string, string> = { bundle: c.bundle, pausedAt: c.sentVersion === 'current' ? (c.org.autoTopupPausedAt ?? '') : 'stale' };
			if (c.enable) fields.enabled = 'on';
			if (c.threshold !== undefined) fields.threshold = c.threshold;
			if (c.consent) fields.consent = 'on';

			const result = await submit('setAutoTopup', fields);

			const after = await orgRow();
			const claim = c.org.autoTopupState === 'in_flight' || c.org.autoTopupAttemptAt !== null;
			if (!c.enable) {
				// Disabling needs no other field and keeps the choices and the consent record.
				expect(result).toMatchObject({ ok: true });
				expect(after).toEqual({ ...before, autoTopupEnabled: 0, autoTopupState: 'disabled', ...(claim ? { autoTopupAttemptAt: null, autoTopupSubmittedAt: null } : {}) });
				const recorded = (await testDb().db.select().from(stripeAutoTopupRecoveries)).filter((r) => r.attemptAt === ATTEMPT);
				expect(recorded).toHaveLength(claim ? 1 : 0);
				// A payment that may have been submitted stays open for recovery.
				if (claim) expect(recorded[0].resolvedAt === null).toBe(c.org.autoTopupAttemptAt === null || c.org.autoTopupSubmittedAt !== null);
			} else {
				const threshold = c.threshold === undefined || c.threshold.trim() === '' ? NaN : Number(c.threshold);
				const available = (BUNDLES as readonly string[]).includes(c.bundle);
				const needsConsent = c.org.autoTopupEnabled !== 1 || !(BUNDLES as readonly string[]).includes(c.org.autoTopupBundle ?? '');
				const rejected =
					!(Number.isInteger(threshold) && threshold >= 0 && threshold <= 1_000_000) ? 400
					: c.org.plan === 'lifetime' ? 400
					: needsConsent && !c.consent ? 400
					: !available ? 400
					: c.bundle !== c.org.autoTopupBundle && claim ? 409
					: c.org.autoTopupPausedAt !== null && c.sentVersion === 'stale' ? 409
					: c.recovery ? 409
					: null;
				if (rejected) {
					expect(result.status).toBe(rejected);
					expect(result.error).toBeTruthy();
					expect(after).toEqual(before);
				} else {
					expect(result).toMatchObject({ ok: true });
					// Enabling afresh, or recovering a disabled one, discards the dead attempt; a plain edit keeps the live claim.
					const reset = c.org.autoTopupEnabled !== 1 || c.org.autoTopupState === 'disabled';
					const consentedAt = needsConsent ? expect.any(String) : before.autoTopupConsentedAt;
					expect(after).toEqual({
						...before,
						autoTopupEnabled: 1,
						autoTopupThreshold: threshold,
						autoTopupBundle: c.bundle,
						autoTopupPauseReason: null,
						...(reset ? { autoTopupState: 'idle', autoTopupFailures: 0, autoTopupAttemptAt: null, autoTopupSubmittedAt: null } : {}),
						...(needsConsent ? { autoTopupConsentText: AUTO_TOPUP_CONSENT_TEXT, autoTopupConsentVersion: LEGAL_VERSION, autoTopupConsentedBy: OWNER.id } : {}),
						autoTopupConsentedAt: consentedAt
					});
					if (needsConsent) expect(after.autoTopupConsentedAt).not.toBe(before.autoTopupConsentedAt);
				}
			}
		}),
		{ numRuns: 300 }
	);
});

test('a billing change between reading the settings and writing them wins', async () => {
	const changeArb = fc.constantFrom(
		"auto_topup_enabled = 0, auto_topup_state = 'disabled', auto_topup_pause_reason = 'refund', auto_topup_paused_at = '2026-09-30T13:10:00.000Z'",
		"plan = 'lifetime'",
		"auto_topup_bundle = 'credits_2000'",
		'recovery'
	);
	await fc.assert(
		fc.asyncProperty(changeArb, fc.constantFrom(null, 0, 1), fc.integer({ min: 0, max: 1000 }), async (change, enabled, threshold) => {
			await fresh();
			await seedOrg({ autoTopupEnabled: enabled, autoTopupState: 'idle', autoTopupBundle: 'credits_500' });
			const client = testDb().client;
			const execute = client.execute.bind(client);
			let written: unknown;
			vi.spyOn(client, 'execute').mockImplementation((async (statement: { sql?: string }) => {
				const text = String(statement.sql ?? statement);
				if (!written && /update "organizations" set/i.test(text) && text.includes('auto_topup_enabled')) {
					await execute(change === 'recovery' ? "insert into stripe_auto_topup_recoveries (org_id, attempt_at) values ('org-1', '2026-09-01T00:00:00.000Z')" : `update organizations set ${change} where id = 'org-1'`);
					written = (await execute("select * from organizations where id = 'org-1'")).rows[0];
				}
				return execute(statement as never);
			}) as never);

			const result = await submit('setAutoTopup', { enabled: 'on', threshold: String(threshold), consent: 'on', bundle: 'credits_500', pausedAt: '' });
			vi.mocked(client.execute).mockRestore();

			expect(result.status).toBe(change === "plan = 'lifetime'" ? 400 : 409);
			expect((await execute("select * from organizations where id = 'org-1'")).rows[0]).toEqual(written);
		})
	);
});
