import { format } from 'node:util';

import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	sendProtonMailEmail: vi.fn(),
	revokeGoogleToken: vi.fn(),
	sessionsRetrieve: vi.fn(),
	customersUpdate: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

vi.mock('nodemailer', async () => (await import('./testsmtp')).mailServer((mail, timeout) => mocks.sendProtonMailEmail(mail, timeout)));

vi.mock('stripe', () => ({
	default: class {
		checkout = { sessions: { retrieve: mocks.sessionsRetrieve } };
		customers = { update: mocks.customersUpdate };
	}
}));

import { encrypt } from './crypto';
import { setupTestDb, testDb, wipeTables } from './testdb';
import { channels, googleRevocationOutbox, memberships, organizations, stripeCheckoutAttempts, stripeSubscriptionPeriods, users } from './db/schema';
import './testarbitraries';
import { SMTP_ENV } from './testsmtp';
import { DeadlineExceededError } from './http';
import { handleStripeEvent } from './stripe/webhooks';
import { buildZeroCreditDeletedEmail, buildZeroCreditWarningEmail, sweepZeroCreditAccounts } from './zeroCredits';

const TABLES = [
	'memberships',
	'organizations',
	'users',
	'sessions',
	'consents',
	'invites',
	'channels',
	'comments',
	'moderation_actions',
	'audit_log',
	'channel_allowed_handles',
	'rules',
	'credit_transactions',
	'stripe_deletion_outbox',
	'google_revocation_outbox',
	'stripe_scrub_outbox',
	'stripe_checkout_attempts',
	'stripe_events',
	'stripe_pending_reversals',
	'stripe_subscription_periods',
	'stripe_lifetime_slots',
	'stripe_lifetime_entitlements',
	'feedback_digests',
	'feedback_findings',
	'finding_evidence',
	'feedback_history_comments'
];

setupTestDb(TABLES);

const DAY = 24 * 60 * 60 * 1000;
const GRACE = 30 * DAY;
const NOTICE = 7 * DAY;
const APP_URL = 'https://moderaty.app';
const iso = (ms: number) => new Date(ms).toISOString();

const spies: { error: ReturnType<typeof vi.spyOn>; warn: ReturnType<typeof vi.spyOn>; info: ReturnType<typeof vi.spyOn> } = {} as never;

/** A clean database, a fixed clock at `now`, and well-behaved providers. */
async function fresh(now: number): Promise<void> {
	vi.restoreAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	await wipeTables(TABLES);
	for (const key of Object.keys(mocks.env)) delete mocks.env[key];
	Object.assign(mocks.env, SMTP_ENV, {
		APP_URL,
		ENCRYPTION_KEY: 'zc-test-key',
		STRIPE_SECRET_KEY: 'sk_test',
		UNLIMITED_ACCESS_EMAILS: '',
		MODERATY_DEPLOYMENT: 'official-hosted'
	});
	mocks.sendProtonMailEmail.mockReset().mockResolvedValue({ messageId: '<m@moderaty.app>' });
	mocks.revokeGoogleToken.mockReset().mockResolvedValue(undefined);
	vi.stubGlobal('fetch', async (_url: string, init: { body: URLSearchParams }) => {
		await mocks.revokeGoogleToken(init.body.get('token'));
		return new Response('');
	});
	mocks.sessionsRetrieve.mockReset();
	mocks.customersUpdate.mockReset().mockResolvedValue({});
	spies.error = vi.spyOn(console, 'error').mockImplementation(() => {});
	spies.warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	spies.info = vi.spyOn(console, 'info').mockImplementation(() => {});
}

beforeEach(() => fresh(Date.now()));
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const nowArb = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) });

interface Stamps {
	since: string | null;
	notifiedAt: string | null;
	warnedAt: string | null;
}

async function seedUser(id: string, createdMs: number | string, stamps: Partial<Stamps> = {}, checkedAt: string | null = null): Promise<void> {
	await testDb().db.insert(users).values({
		id,
		googleSub: `sub-${id}`,
		email: `${id.replaceAll('%', 'p')}@example.com`,
		displayName: id,
		createdAt: typeof createdMs === 'string' ? createdMs : iso(createdMs),
		zeroCreditsSince: stamps.since ?? null,
		zeroCreditsNotifiedAt: stamps.notifiedAt ?? null,
		zeroCreditsWarnedAt: stamps.warnedAt ?? null,
		zeroCreditsCheckedAt: checkedAt
	});
}

async function seedOrg(userId: string, orgId: string, values: Partial<typeof organizations.$inferInsert> = {}, role: 'owner' | 'member' = 'owner', personal = true): Promise<void> {
	await testDb().db.insert(organizations).values({ id: orgId, name: orgId, personalFor: personal ? userId : null, ...values });
	await testDb().db.insert(memberships).values({ userId, orgId, role });
}

/** A billing-engaged account with no credits left, in org `org-<id>`. */
async function seedBroke(id: string, stamps: Partial<Stamps> = {}): Promise<void> {
	await seedUser(id, Date.now() - 400 * DAY, stamps);
	await seedOrg(id, `org-${id}`, { creditsRemaining: 0 });
}

/** Countdown expired and warned: the next sweep deletes. */
const dueForDeletion = (): Stamps => ({ since: iso(Date.now() - 31 * DAY), notifiedAt: iso(Date.now() - 8 * DAY), warnedAt: iso(Date.now() - 8 * DAY) });

async function userRow(id: string) {
	return (await testDb().db.select().from(users).where(eq(users.id, id)).get())!;
}

async function stampsOf(id: string): Promise<Stamps> {
	const row = await userRow(id);
	return { since: row.zeroCreditsSince, notifiedAt: row.zeroCreditsNotifiedAt, warnedAt: row.zeroCreditsWarnedAt };
}

const isDeleted = async (id: string) => (await userRow(id)).googleSub.startsWith('deleted:');
const mails = () => mocks.sendProtonMailEmail.mock.calls.map((call) => call[0] as { toEmail: string; subject: string; textPart: string });
const logged = (level: 'error' | 'warn' | 'info') => spies[level].mock.calls.map((args: unknown[]) => format(...(args as unknown[]))).join('\n');
const NO_STAMPS: Stamps = { since: null, notifiedAt: null, warnedAt: null };

/** Runs `onSet` whenever an update through the app's db handle sets matching values. */
function onUpdate(onSet: (values: Record<string, unknown>) => void): void {
	const real = testDb().db.update.bind(testDb().db) as (table: unknown) => { set: (values: Record<string, unknown>) => unknown };
	vi.spyOn(testDb().db, 'update').mockImplementation(((table: unknown) => {
		const builder = real(table);
		const set = builder.set.bind(builder);
		builder.set = (values) => {
			onSet(values);
			return set(values);
		};
		return builder;
	}) as never);
}

async function withTrigger<T>(definition: string, run: () => Promise<T>): Promise<T> {
	await testDb().client.execute(`CREATE TRIGGER injected ${definition}`);
	try {
		return await run();
	} finally {
		await testDb().client.execute('DROP TRIGGER injected');
	}
}

interface OrgSpec {
	plan: 'free' | 'hosted' | 'lifetime';
	credits: number | null;
	status: string | null;
	role: 'owner' | 'member';
	period: { status: 'paid' | 'void' | 'refunded' | 'disputed'; current: boolean; included: number; consumed: number } | null;
}

const orgArb: fc.Arbitrary<OrgSpec> = fc.record({
	plan: fc.oneof({ weight: 4, arbitrary: fc.constantFrom('free' as const, 'hosted' as const) }, { weight: 1, arbitrary: fc.constant('lifetime' as const) }),
	credits: fc.oneof(fc.constantFrom(null, 0), fc.integer({ min: -50, max: 50 })),
	status: fc.constantFrom(null, 'active', 'trialing', 'past_due', 'unpaid', 'canceled', 'incomplete'),
	role: fc.constantFrom('owner' as const, 'member' as const),
	period: fc.option(
		fc.record({
			status: fc.constantFrom('paid' as const, 'void' as const, 'refunded' as const, 'disputed' as const),
			current: fc.boolean(),
			included: fc.integer({ min: 0, max: 100 }),
			consumed: fc.integer({ min: 0, max: 100 })
		}),
		{ nil: null }
	)
});

/** No granted balance and no money taken: engaged only if the plan itself is hosted. */
const bareOrgArb: fc.Arbitrary<OrgSpec> = fc.record({
	plan: fc.constantFrom('free' as const, 'free' as const, 'hosted' as const),
	credits: fc.constant(null),
	status: fc.constantFrom(null, 'active', 'canceled', 'incomplete'),
	role: fc.constantFrom('owner' as const, 'member' as const),
	period: fc.constantFrom(null, { status: 'void' as const, current: true, included: 100, consumed: 0 })
});

const orgsArb = fc.oneof(
	fc.array(orgArb, { minLength: 1, maxLength: 3 }),
	fc.array(bareOrgArb, { minLength: 1, maxLength: 2 }),
	fc.tuple(orgArb, bareOrgArb)
);

const ageArb = fc.oneof(fc.constantFrom(0, GRACE - 1, GRACE, GRACE + 1), fc.integer({ min: 0, max: 400 * DAY }));

test('the countdown runs only for an engaged account whose engaged orgs are all out of funds, or a never-purchased one past 30 days', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			orgsArb,
			ageArb,
			fc.constantFrom('official-hosted' as const, 'self-hosted' as const),
			fc.boolean(),
			fc.boolean(),
			async (now, orgs, age, mode, listed, counting) => {
				await fresh(now);
				const before = counting ? iso(now - DAY) : null;
				await seedUser('u', now - age, { since: before });
				mocks.env.MODERATY_DEPLOYMENT = mode;
				mocks.env.UNLIMITED_ACCESS_EMAILS = listed ? 'U@Example.com' : 'someone@else.com';
				for (const [i, org] of orgs.entries()) {
					await seedOrg('u', `org-${i}`, { plan: org.plan, creditsRemaining: org.credits, stripeSubscriptionId: org.status ? `sub_${i}` : null, stripeSubscriptionStatus: org.status }, org.role, i === 0);
					if (org.period) {
						await testDb().db.insert(stripeSubscriptionPeriods).values({
							orgId: `org-${i}`, subscriptionId: `sub_${i}`, invoiceId: `in_${i}`, periodKey: `k${i}`,
							periodStart: iso(now - (org.period.current ? DAY : 60 * DAY)),
							periodEnd: iso(now + (org.period.current ? DAY : -30 * DAY)),
							includedCredits: org.period.included, consumedCredits: org.period.consumed, status: org.period.status
						});
					}
				}

				const exempt = orgs.some((o) => o.plan === 'lifetime') || (mode === 'official-hosted' && listed && orgs.some((o) => o.role === 'owner'));
				const unfunded = (o: OrgSpec) => {
					const allowance = o.period?.status === 'paid' && o.period.current ? o.period.included - o.period.consumed : 0;
					return (o.credits ?? 0) + allowance <= 0 && !['active', 'trialing', 'past_due'].includes(o.status ?? '');
				};
				const engaged = orgs.filter((o) => o.plan === 'hosted' || o.credits !== null || (o.period !== null && o.period.status !== 'void'));
				const broke = !exempt && (engaged.length ? engaged.every(unfunded) : mode === 'official-hosted' && age >= GRACE);

				expect(await sweepZeroCreditAccounts()).toEqual({ evaluated: 1, warned: 0, deleted: 0, errors: 0 });
				expect(await stampsOf('u')).toEqual({ ...NO_STAMPS, since: broke ? (before ?? iso(now)) : null });
				// Clearing a running countdown is reported; nothing else is.
				expect(spies.info).toHaveBeenCalledTimes(!broke && counting ? 1 : 0);
				expect(mails()).toEqual([]);
			}
		)
	);
});

type Mail = 'ok' | 'fails' | 'noAppUrl';

test('over any sequence of days, funding and mail outages: warn at most weekly, delete only after a delivered warning and 30 days', async () => {
	const stepArb = fc.record({
		wait: fc.oneof(fc.constantFrom(0, DAY, NOTICE - 1, NOTICE, 8 * DAY, GRACE - NOTICE, GRACE), fc.integer({ min: 0, max: 35 * DAY })),
		funded: fc.oneof({ weight: 5, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
		mail: fc.oneof({ weight: 4, arbitrary: fc.constant<Mail>('ok') }, { weight: 1, arbitrary: fc.constantFrom<Mail>('fails', 'noAppUrl') })
	});
	const ago = fc.option(fc.oneof(fc.constantFrom(0, NOTICE - 1, NOTICE, GRACE - 1, GRACE), fc.integer({ min: 0, max: 60 * DAY })), { nil: null });
	await fc.assert(
		fc.asyncProperty(nowArb, ago, ago, fc.oneof(ago, fc.constant('atStart' as const)), fc.array(stepArb, { minLength: 1, maxLength: 10 }), fc.boolean(), async (start, since, notified, warnedAgo, steps, neverBought) => {
			await fresh(start);
			const warned = warnedAgo === 'atStart' ? since : warnedAgo;
			const at = (value: number | null) => (value === null ? null : start - value);
			let model = { since: at(since), notified: at(notified), warned: at(warned) };
			const stored = () => ({
				since: model.since === null ? null : iso(model.since),
				notifiedAt: model.notified === null ? null : iso(model.notified),
				warnedAt: model.warned === null ? null : iso(model.warned)
			});
			await seedBroke('u', stored());
			// A never-purchased account past its purchase grace follows the same countdown.
			const empty = neverBought ? null : 0;
			await testDb().db.update(organizations).set({ creditsRemaining: empty });
			let now = start;
			for (const step of steps) {
				now += step.wait;
				vi.setSystemTime(now);
				await testDb().db.update(organizations).set({ creditsRemaining: step.funded ? 50 : empty });
				mocks.sendProtonMailEmail.mockReset().mockResolvedValue({});
				if (step.mail === 'fails') mocks.sendProtonMailEmail.mockRejectedValue(new Error('smtp down'));
				mocks.env.APP_URL = step.mail === 'noAppUrl' ? undefined : APP_URL;

				const expected = { evaluated: 1, warned: 0, deleted: 0, errors: 0 };
				let warning: { daysLeft: number; on: string } | null = null;
				let restarted = false;
				spies.error.mockClear();
				spies.warn.mockClear();
				if (step.funded) {
					if (model.since !== null) model = { since: null, notified: null, warned: null };
				} else if (model.since === null) {
					model = { since: now, notified: null, warned: null };
				} else if (now - model.since >= GRACE) {
					restarted = model.warned === null || model.warned < model.since;
					if (restarted) model = { since: now, notified: null, warned: null };
					else expected.deleted = 1;
				} else if (now - model.since >= NOTICE && (model.notified === null || now - model.notified >= NOTICE)) {
					if (step.mail !== 'noAppUrl') warning = { daysLeft: Math.ceil((GRACE - (now - model.since)) / DAY), on: iso(model.since + GRACE).slice(0, 10) };
					if (step.mail === 'ok') {
						expected.warned = 1;
						model = { since: model.since, notified: now, warned: now };
					} else {
						// A failed evaluation is counted as an error, not as evaluated.
						expected.evaluated = 0;
						expected.errors = 1;
					}
				}

				const result = await sweepZeroCreditAccounts();
				expect(result).toEqual(expected);
				if (expected.deleted) {
					expect(await isDeleted('u')).toBe(true);
					expect(mails()).toHaveLength(1);
					break;
				}
				expect(await isDeleted('u')).toBe(false);
				expect(await stampsOf('u')).toEqual(stored());
				// A restarted window is loud; a recorded warning is not reported as lost.
				if (restarted) expect(logged('error')).toContain('user u ');
				expect(spies.warn).not.toHaveBeenCalled();
				expect(mails()).toHaveLength(warning ? 1 : 0);
				if (warning) {
					expect(mails()[0].toEmail).toBe('u@example.com');
					expect(mails()[0].subject).toContain(`${warning.daysLeft} days`);
					expect(mails()[0].textPart).toContain(warning.on);
					expect(mails()[0].textPart).toContain(`${APP_URL}/usage`);
				}
			}
		})
	);
});

test('an account that cannot be read is reported and never warned or deleted', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			fc.constantFrom('noOrgs', 'createdAt', 'since', 'notifiedAt', 'warnedAt'),
			fc.stringMatching(/^[a-z ]{1,12}$/),
			async (now, broken, junk) => {
				await fresh(now);
				const stamps: Stamps = { ...dueForDeletion() };
				if (broken === 'since' || broken === 'notifiedAt' || broken === 'warnedAt') stamps[broken] = junk;
				if (broken === 'createdAt') {
					await seedUser('u', junk);
					await seedOrg('u', 'org-u');
				} else if (broken === 'noOrgs') {
					await seedUser('u', now - 400 * DAY, stamps);
				} else {
					await seedBroke('u', stamps);
				}
				const before = await stampsOf('u');
				const result = await sweepZeroCreditAccounts();
				expect(result).toEqual({ evaluated: broken === 'createdAt' ? 0 : 1, warned: 0, deleted: 0, errors: broken === 'createdAt' ? 1 : 0 });
				expect(await stampsOf('u')).toEqual(before);
				expect(await isDeleted('u')).toBe(false);
				expect(mails()).toEqual([]);
				expect(logged('error')).toMatch(/\bu\b/);
			}
		)
	);
});

test('a write by another run between the batch read and a transition wins, and nothing is sent or deleted over it', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			fc.constantFrom('stamp', 'clear', 'warn', 'restart', 'delete'),
			fc.constantFrom('since', 'notified'),
			fc.integer({ min: 1, max: NOTICE - 1 }),
			async (now, stage, wrote, recent) => {
				await fresh(now);
				// Only the warning claim and the window restart also guard the claim stamp.
				const column = stage === 'stamp' || stage === 'clear' || stage === 'delete' ? 'since' : wrote;
				const value = iso(now - recent);
				const stamps: Record<typeof stage, Stamps> = {
					stamp: NO_STAMPS,
					clear: { since: iso(now - 9 * DAY), notifiedAt: null, warnedAt: null },
					warn: { since: iso(now - 9 * DAY), notifiedAt: null, warnedAt: null },
					restart: { since: iso(now - 31 * DAY), notifiedAt: null, warnedAt: null },
					delete: dueForDeletion()
				};
				await seedBroke('u', stamps[stage]);
				if (stage === 'clear') await testDb().db.update(organizations).set({ creditsRemaining: 10 });
				const written = column === 'since' ? 'zero_credits_since' : 'zero_credits_notified_at';

				await withTrigger(`AFTER UPDATE OF zero_credits_checked_at ON users BEGIN UPDATE users SET ${written} = '${value}' WHERE id = NEW.id; END`, async () => {
					expect(await sweepZeroCreditAccounts()).toMatchObject({ warned: 0, deleted: 0, errors: 0 });
				});

				expect(await stampsOf('u')).toEqual({ ...stamps[stage], [column === 'since' ? 'since' : 'notifiedAt']: value });
				expect(await isDeleted('u')).toBe(false);
				expect(mails()).toEqual([]);
			}
		)
	);
});

test('overlapping sweeps send each warning once', async () => {
	await fc.assert(
		fc.asyncProperty(nowArb, fc.integer({ min: NOTICE, max: GRACE - 1 }), fc.integer({ min: 2, max: 4 }), async (now, age, runs) => {
			await fresh(now);
			await seedBroke('u', { since: iso(now - age) });
			const results = await Promise.all(Array.from({ length: runs }, () => sweepZeroCreditAccounts()));
			expect(results.reduce((sum, r) => sum + r.warned, 0)).toBe(1);
			expect(mails()).toHaveLength(1);
		}),
		{ numRuns: 100 }
	);
});

test('a warning that moved on while the mail was in flight is not recorded as delivered', async () => {
	await fc.assert(
		fc.asyncProperty(nowArb, fc.constantFrom('zeroCreditsSince', 'zeroCreditsNotifiedAt'), fc.integer({ min: 1, max: DAY }), async (now, column, later) => {
			await fresh(now);
			await seedBroke('u', { since: iso(now - 8 * DAY) });
			mocks.sendProtonMailEmail.mockImplementation(async () => {
				await testDb().db.update(users).set({ [column]: iso(now + later) });
			});
			expect(await sweepZeroCreditAccounts()).toMatchObject({ warned: 1, errors: 0 });
			expect((await stampsOf('u')).warnedAt).toBeNull();
			expect(logged('warn')).toContain('user u ');
		})
	);
});

test('funding, a new checkout or a lost membership landing at any step is seen before the mail goes out or the account is erased', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			fc.constantFrom('warningClaim', 'deletionClaim', 'eraseLock'),
			fc.constantFrom('topup', 'checkout', 'orphaned'),
			fc.constantFrom('pending', 'open', 'manual_refund_required'),
			fc.integer({ min: 0, max: 400 }),
			fc.option(fc.integer({ min: NOTICE, max: 3 * NOTICE }), { nil: null }),
			async (now, point, event, status, checkoutAge, notifiedAgo) => {
				await fresh(now);
				const before: Stamps =
					point === 'warningClaim'
						? { since: iso(now - 25 * DAY), notifiedAt: notifiedAgo === null ? null : iso(now - notifiedAgo), warnedAt: null }
						: dueForDeletion();
				await seedBroke('u', before);
				const when = {
					warningClaim: 'AFTER UPDATE OF zero_credits_notified_at ON users WHEN NEW.zero_credits_notified_at IS NOT NULL',
					deletionClaim: 'AFTER UPDATE OF zero_credits_since ON users WHEN NEW.zero_credits_since IS NULL',
					eraseLock: 'AFTER UPDATE OF google_sub ON users'
				}[point];
				const change = {
					topup: 'UPDATE organizations SET credits_remaining = 50',
					checkout: `INSERT INTO stripe_checkout_attempts (attempt_id, org_id, product, idempotency_key, status, updated_at) VALUES ('att', 'org-u', 'credits_500', 'idem', '${status}', '${iso(now - checkoutAge * DAY)}')`,
					orphaned: 'DELETE FROM memberships'
				}[event];

				const result = await withTrigger(`${when} BEGIN ${change}; END`, () => sweepZeroCreditAccounts());

				expect(result).toMatchObject({ deleted: 0, errors: 0 });
				expect(await isDeleted('u')).toBe(false);
				const after = await stampsOf('u');
				if (point === 'warningClaim') {
					// An unpaid checkout does not fund the account: the warning still goes out.
					expect(mails()).toHaveLength(event === 'checkout' ? 1 : 0);
					expect(result.warned).toBe(mails().length);
					if (event === 'topup') expect(after).toEqual(NO_STAMPS);
					if (event === 'orphaned') expect(after).toEqual(before);
				} else {
					expect(mails()).toEqual([]);
					// A payment in flight keeps the same countdown; anything else leaves a clean slate.
					expect(after).toEqual(event === 'checkout' ? before : NO_STAMPS);
				}
				if (point !== 'warningClaim') expect(logged('info') + logged('error')).toContain('user u ');
				if (event === 'orphaned') expect(logged(point === 'eraseLock' ? 'info' : 'error')).toContain('user u ');
			}
		)
	);
});

test('a warning that could not be sent or recorded stays due and goes out on the next sweep', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			fc.constantFrom('mail', 'marker', 'appUrl', 'deadlineBeforeSend', 'deadlineInSend'),
			fc.integer({ min: 8 * DAY, max: GRACE - 2 * DAY }),
			fc.option(fc.integer({ min: NOTICE, max: 3 * NOTICE }), { nil: null }),
			fc.constantFrom('%s', '%d', '%o', '%j'),
			fc.integer({ min: 2_000, max: 9_999 }),
			async (now, failure, age, notifiedAgo, specifier, room) => {
				await fresh(now);
				const first = `a${specifier}`;
				const before: Stamps = { since: iso(now - age), notifiedAt: notifiedAgo === null ? null : iso(now - notifiedAgo), warnedAt: null };
				await seedBroke(first, before);
				await seedBroke('b', before);
				const deadline = now + room;
				if (failure === 'mail') mocks.sendProtonMailEmail.mockRejectedValueOnce(new Error('smtp down'));
				if (failure === 'appUrl') delete mocks.env.APP_URL;
				if (failure === 'deadlineInSend') mocks.sendProtonMailEmail.mockRejectedValueOnce(new DeadlineExceededError());
				if (failure === 'deadlineBeforeSend') onUpdate((values) => values.zeroCreditsNotifiedAt && vi.setSystemTime(deadline + 1));
				const sweep = () => sweepZeroCreditAccounts(10, deadline);
				const outOfTime = failure === 'deadlineBeforeSend' || failure === 'deadlineInSend';

				const result =
					failure === 'marker'
						? await withTrigger(`BEFORE UPDATE OF zero_credits_warned_at ON users WHEN NEW.zero_credits_warned_at IS NOT NULL AND NEW.id = '${first}' BEGIN SELECT RAISE(ABORT, 'marker write failed'); END`, sweep)
						: await sweep();

				expect(result.errors).toBe(outOfTime ? 0 : failure === 'appUrl' ? 2 : 1);
				expect(result.warned).toBe(outOfTime || failure === 'appUrl' ? 0 : 1);
				expect(await stampsOf(first)).toEqual(before);
				if (outOfTime) {
					// Running out of time is reported; the rest of the batch is left for the next tick.
					if (failure === 'deadlineInSend') expect(logged('error')).toContain('deadline');
					expect((await userRow('b')).zeroCreditsCheckedAt).toBeNull();
					expect(mails()).toHaveLength(failure === 'deadlineInSend' ? 1 : 0);
					if (failure === 'deadlineInSend') expect(mocks.sendProtonMailEmail.mock.calls[0][1]).toBe(room);
				} else {
					const call = spies.error.mock.calls.find((args: unknown[]) => String(args[0]).includes('evaluation failed'))!;
					expect(format(...(call as unknown[]))).toContain(first);
					expect(format(...(call as unknown[]))).toMatch(/SMTP failure|marker write|APP_URL|zero_credits_warned_at/);
				}

				vi.restoreAllMocks();
				mocks.env.APP_URL = APP_URL;
				mocks.sendProtonMailEmail.mockClear();
				vi.spyOn(console, 'info').mockImplementation(() => {});
				await sweepZeroCreditAccounts();
				expect(mails().map((m) => m.toEmail)).toContain('ap' + specifier.slice(1) + '@example.com');
				expect((await stampsOf(first)).warnedAt).toBe(iso(Date.now()));
			}
		)
	);
});

const SHIELDING = ['pending', 'open', 'manual_refund_required'];

test('an unresolved or refund-owed checkout of any age holds the account and its countdown; resolving it releases both', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			fc.array(
				fc.record({
					status: fc.constantFrom(...SHIELDING, 'fulfilled', 'expired'),
					age: fc.integer({ min: 0, max: 400 }),
					org: fc.constantFrom('org-u', 'org-team', 'org-other')
				}),
				{ maxLength: 3 }
			),
			async (now, attempts) => {
				await fresh(now);
				const before = dueForDeletion();
				await seedBroke('u', before);
				await seedOrg('u', 'org-team', {}, 'member', false);
				await testDb().db.insert(organizations).values({ id: 'org-other', name: 'other' });
				for (const [i, attempt] of attempts.entries()) {
					await testDb().db.insert(stripeCheckoutAttempts).values({
						attemptId: `a${i}`, idempotencyKey: `k${i}`, product: 'credits_500', orgId: attempt.org,
						status: attempt.status, createdAt: iso(now - attempt.age * DAY), updatedAt: iso(now - attempt.age * DAY)
					});
				}
				const held = attempts.some((a) => a.org !== 'org-other' && SHIELDING.includes(a.status));

				expect(await sweepZeroCreditAccounts()).toMatchObject({ deleted: held ? 0 : 1, errors: 0 });
				expect(mocks.sessionsRetrieve).not.toHaveBeenCalled();
				if (held) {
					expect(await stampsOf('u')).toEqual(before);
					expect(mails()).toEqual([]);

					await testDb().db.update(stripeCheckoutAttempts).set({ status: 'expired' });
					expect(await sweepZeroCreditAccounts()).toMatchObject({ deleted: 1, errors: 0 });
				}
			}
		)
	);
});

test('the account follows what Stripe finally says about a late checkout: credits if paid, deletion if not', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			fc.constantFrom('paid', 'expired', 'asyncFailed'),
			fc.constantFrom('pending', 'open'),
			fc.integer({ min: 4, max: 60 }),
			fc.boolean(),
			async (now, outcome, status, age, unreachable) => {
				await fresh(now);
				await seedBroke('u', dueForDeletion());
				await testDb().db.insert(stripeCheckoutAttempts).values([
					{ attemptId: 'late', orgId: 'org-u', product: 'credits_500', idempotencyKey: 'late', stripeSessionId: 'cs_late', status, updatedAt: iso(now - age * DAY) },
					{ attemptId: 'other', orgId: 'org-u', product: 'credits_500', idempotencyKey: 'other', stripeSessionId: 'cs_other', status: 'fulfilled' }
				]);
				const session =
					outcome === 'paid'
						? { id: 'cs_late', mode: 'payment', status: 'complete', payment_status: 'paid', metadata: { org_id: 'org-u', bundle: 'credits_500' }, customer: 'cus_1', payment_intent: { id: 'pi_1', payment_method: 'pm_1', latest_charge: 'ch_1' } }
						: { id: 'cs_late', metadata: { org_id: 'org-u' }, payment_intent: null };
				mocks.sessionsRetrieve.mockResolvedValue(session);
				const type = { paid: 'checkout.session.completed', expired: 'checkout.session.expired', asyncFailed: 'checkout.session.async_payment_failed' }[outcome];
				const event = () => handleStripeEvent({ id: 'evt_1', type, data: { object: { id: 'cs_late', object: 'checkout.session' } } } as never);
				expect(await sweepZeroCreditAccounts()).toMatchObject({ deleted: 0, errors: 0 });

				if (unreachable && outcome !== 'expired') {
					mocks.sessionsRetrieve.mockRejectedValueOnce(new Error('Stripe unavailable'));
					await expect(event()).rejects.toThrow('Stripe unavailable');
					expect(await sweepZeroCreditAccounts()).toMatchObject({ deleted: 0, errors: 0 });
				}
				expect(await event()).toBe(true);
				expect(await event()).toBe(true);

				const paid = outcome === 'paid';
				expect((await testDb().db.select().from(organizations).get())!.creditsRemaining).toBe(paid ? 500 : 0);
				expect(await sweepZeroCreditAccounts()).toMatchObject({ deleted: paid ? 0 : 1, errors: 0 });
				expect(await isDeleted('u')).toBe(!paid);
				if (paid) expect(await stampsOf('u')).toEqual(NO_STAMPS);
			}
		)
	);
});

test('deletion erases the account, revokes or keeps queued every grant, and only then sends the notice', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			fc.array(fc.boolean(), { maxLength: 3 }),
			fc.boolean(),
			fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }),
			fc.constantFrom('%s', '%d', '%o'),
			fc.integer({ min: 2_000, max: 9_999 }),
			async (now, grantsFail, noticeFails, outOfTimeAfter, specifier, room) => {
				await fresh(now);
				const id = `d${specifier}`;
				await seedBroke(id, dueForDeletion());
				for (const i of grantsFail.keys()) {
					await testDb().db.insert(channels).values({ id: `UC-${i}`, userId: id, orgId: `org-${id}`, title: 'c', refreshTokenEnc: encrypt(`tok-${i}`) });
				}
				const deadline = now + room;
				const limits = vi.spyOn(AbortSignal, 'timeout');
				let attempts = 0;
				mocks.revokeGoogleToken.mockImplementation(async (token: string) => {
					attempts += 1;
					if (attempts === outOfTimeAfter) vi.setSystemTime(deadline + 1);
					if (grantsFail[Number(token.slice(4))]) throw new Error('revoke failed');
				});
				const goneAtSend: boolean[] = [];
				mocks.sendProtonMailEmail.mockImplementation(async () => {
					goneAtSend.push(await isDeleted(id));
					if (noticeFails) throw new Error('smtp down');
				});

				expect(await sweepZeroCreditAccounts(10, deadline)).toEqual({ evaluated: 1, warned: 0, deleted: 1, errors: 0 });

				expect(await userRow(id)).toMatchObject({ googleSub: `deleted:${id}`, email: '[deleted]', displayName: '[deleted]' });
				expect(await testDb().db.select().from(organizations)).toEqual([]);
				expect(await testDb().db.select().from(memberships)).toEqual([]);
				expect(await testDb().db.select().from(channels)).toEqual([]);
				// A run that spent its time revoking has none left for the notice.
				const late = outOfTimeAfter !== null && outOfTimeAfter <= grantsFail.length;
				expect(goneAtSend).toEqual(late ? [] : [true]);
				const tried = Math.min(grantsFail.length, outOfTimeAfter ?? Infinity);
				expect(mocks.revokeGoogleToken).toHaveBeenCalledTimes(tried);
				// Each revocation gets the time left before the deadline.
				expect(limits.mock.calls.map(([limit]) => limit)).toEqual(Array(tried).fill(room));
				const revoked = mocks.revokeGoogleToken.mock.calls.filter((call) => !grantsFail[Number(String(call[0]).slice(4))]).length;
				expect(await testDb().db.select().from(googleRevocationOutbox)).toHaveLength(grantsFail.length - revoked);
				if (noticeFails || late) {
					const call = spies.error.mock.calls.find((args: unknown[]) => String(args[0]).includes('post-deletion notice'))!;
					expect(format(...(call as unknown[]))).toContain(id);
				}

				mocks.sendProtonMailEmail.mockClear();
				expect(await sweepZeroCreditAccounts()).toMatchObject({ evaluated: 0, deleted: 0 });
				expect(mails()).toEqual([]);
			}
		)
	);
});

test('a deletion that fails or runs out of time erases nothing and says nothing', async () => {
	await fc.assert(
		fc.asyncProperty(nowArb, fc.constantFrom('refused', 'beforeClaim', 'afterClaim'), fc.integer({ min: 1, max: DAY }), async (now, why, budget) => {
			await fresh(now);
			const before = dueForDeletion();
			await seedBroke('u', before);
			const deadline = now + budget;
			if (why === 'refused') {
				// A second member in a personal org is a data bug the erase refuses.
				await seedUser('v', now);
				await testDb().db.insert(memberships).values({ userId: 'v', orgId: 'org-u', role: 'member' });
				await testDb().db.update(users).set({ zeroCreditsCheckedAt: iso(now) }).where(eq(users.id, 'v'));
			}
			if (why !== 'refused') {
				const column = why === 'beforeClaim' ? 'zeroCreditsCheckedAt' : 'zeroCreditsSince';
				onUpdate((values) => column in values && vi.setSystemTime(deadline + 1));
			}

			const result = await sweepZeroCreditAccounts(1, deadline);

			expect(result).toMatchObject({ deleted: 0, errors: why === 'refused' ? 1 : 0 });
			expect(await isDeleted('u')).toBe(false);
			expect(mails()).toEqual([]);
			// Once the countdown is claimed, the survivor starts a fresh window.
			expect(await stampsOf('u')).toEqual(why === 'beforeClaim' ? before : NO_STAMPS);
		})
	);
});

test('each sweep takes the least recently checked live accounts up to its limit, so every account gets its turn', async () => {
	await fc.assert(
		fc.asyncProperty(
			nowArb,
			fc.array(fc.record({ checked: fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }), deleted: fc.boolean() }), { minLength: 1, maxLength: 30 }),
			fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
			async (now, accounts, limit) => {
				await fresh(now);
				const rows = accounts.map((a, i) => ({ id: `u${String(i).padStart(2, '0')}`, ...a }));
				for (const row of rows) {
					await seedUser(row.id, now, {}, row.checked === null ? null : iso(now - row.checked * DAY));
					await seedOrg(row.id, `org-${row.id}`, { creditsRemaining: 10 });
					if (row.deleted) await testDb().db.update(users).set({ googleSub: `deleted:${row.id}` }).where(eq(users.id, row.id));
				}
				const size = limit ?? 25;
				const live = rows.filter((r) => !r.deleted);
				const queue = [...live].sort((a, b) => (b.checked ?? Infinity) - (a.checked ?? Infinity) || a.id.localeCompare(b.id));
				const checked = async () => (await testDb().db.select().from(users)).filter((u) => u.zeroCreditsCheckedAt === iso(Date.now())).map((u) => u.id).sort();

				expect(await sweepZeroCreditAccounts(limit, now)).toMatchObject({ evaluated: 0, errors: 0 });
				expect(await checked()).toEqual([]);

				expect((await sweepZeroCreditAccounts(limit)).evaluated).toBe(Math.min(size, live.length));
				expect(await checked()).toEqual(queue.slice(0, size).map((r) => r.id).sort());

				const waiting = queue.slice(size);
				vi.setSystemTime(now + 1);
				await sweepZeroCreditAccounts(limit);
				for (const row of waiting.slice(0, size)) expect(await checked()).toContain(row.id);
			}
		),
		{ numRuns: 100 }
	);
});

const textArb = fc.string({ unit: fc.constantFrom('a', 'b', ' ', '<', '>', '&', '"', "'", 's', 'c', '/'), minLength: 1, maxLength: 12 });
const count = (text: string, mark: string) => text.split(mark).length - 1;

test('e-mails carry the name, date and link, and no input can add markup to the HTML', () => {
	fc.assert(
		fc.property(textArb, textArb, textArb, fc.integer({ min: 1, max: 30 }), (name, date, url, daysLeft) => {
			const warning = buildZeroCreditWarningEmail({ name, daysLeft, deletionDateIso: date, usageUrl: url });
			const harmless = buildZeroCreditWarningEmail({ name: 'n', daysLeft, deletionDateIso: 'd', usageUrl: 'u' });
			for (const mark of ['<', '>', '"']) expect(count(warning.htmlPart, mark)).toBe(count(harmless.htmlPart, mark));
			expect(warning.subject).toContain(String(daysLeft));
			for (const value of [name, date, url]) expect(warning.textPart).toContain(value);
			const marked = buildZeroCreditWarningEmail({ name: 'zName', daysLeft, deletionDateIso: 'zDate', usageUrl: 'zUrl' });
			for (const value of ['zName', 'zDate', 'href="zUrl"']) expect(marked.htmlPart).toContain(value);

			const notice = buildZeroCreditDeletedEmail({ name });
			const plain = buildZeroCreditDeletedEmail({ name: 'n' });
			for (const mark of ['<', '>', '"']) expect(count(notice.htmlPart, mark)).toBe(count(plain.htmlPart, mark));
			expect(notice.textPart).toContain(name);
			expect(notice.subject).not.toBe('');
			expect(buildZeroCreditDeletedEmail({ name: 'zName' }).htmlPart).toContain('zName');
		})
	);
});
