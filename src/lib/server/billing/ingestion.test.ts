import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { UNLIMITED_ACCESS_EMAILS: undefined as string | undefined, MODERATY_DEPLOYMENT: undefined as string | undefined }
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
// The real claim runs by default; a property can make one channel claim fail.
vi.mock('$lib/server/dryRun', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/server/dryRun')>();
	return { ...actual, claimDryRun: vi.fn(actual.claimDryRun) };
});

import { channels, memberships, organizations, stripeSubscriptionPeriods, users } from '$lib/server/db/schema';
import { DAY_MS, freeDryRunStampOf, setupTestDb, statementSql, testDb, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
// After testdb: its db mock must be registered before dryRun.ts loads the db.
import { claimDryRun, type PreviewFeature } from '$lib/server/dryRun';
import { claimDryRunForOrg, FREE_DRY_RUN_USED, FREE_RUN_NOT_RETURNED, ingestionBlock, refusalMessage, releaseFreeDryRun, unpaidOrgIds, userIsFunded } from './ingestion';

const TABLES = ['channels', 'memberships', 'organizations', 'stripe_subscription_periods', 'users'];
setupTestDb(TABLES);

const NOW = Date.parse('2026-11-05T12:00:00.000Z');
const UNSET_DEPLOYMENT = 'MODERATY_DEPLOYMENT must be set to official-hosted or self-hosted';
const at = (offset: number) => new Date(NOW + offset).toISOString();

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'], now: NOW });
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.mocked(claimDryRun).mockClear();
	mocks.env.MODERATY_DEPLOYMENT = 'official-hosted';
	mocks.env.UNLIMITED_ACCESS_EMAILS = '';
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const ORGS = ['org-a', 'org-b', 'org-c'] as const;
const USERS = ['user-1', 'user-2', 'user-3', 'user-4'] as const;
const emailOf = (userId: string) => `${userId}@example.test`;

const offset = fc.constantFrom(-2 * DAY_MS, -DAY_MS, -1, 0, 1, DAY_MS);
const periodArb = fc.record({ status: fc.constantFrom('paid' as const, 'paid' as const, 'void' as const, 'refunded' as const, 'disputed' as const), start: offset, end: offset });
const orgArb = fc.record({
	plan: fc.constantFrom('free', 'hosted', 'lifetime'),
	credits: fc.oneof(fc.constant(null), fc.constant(0), fc.integer({ min: 1, max: 100 })),
	periods: fc.array(periodArb, { maxLength: 2 }),
	channels: fc.array(fc.boolean(), { maxLength: 2 })
});
const worldArb = fc.record({
	orgs: fc.tuple(orgArb, orgArb, orgArb),
	members: fc.uniqueArray(fc.record({ user: fc.constantFrom(...USERS), org: fc.constantFrom(...ORGS), role: fc.constantFrom('owner' as const, 'admin' as const, 'member' as const) }), { maxLength: 6, selector: (m) => `${m.user} ${m.org}` }),
	listed: fc.subarray([...USERS])
});
type World = typeof worldArb extends fc.Arbitrary<infer T> ? T : never;

async function seedWorld(world: World): Promise<void> {
	await wipeTables(TABLES);
	const db = testDb().db;
	await db.insert(users).values(USERS.map((id) => ({ id, googleSub: `sub-${id}`, email: emailOf(id), displayName: id })));
	for (const [i, org] of world.orgs.entries()) {
		const id = ORGS[i];
		await db.insert(organizations).values({ id, name: id, plan: org.plan, creditsRemaining: org.credits });
		for (const [n, period] of org.periods.entries()) {
			await db.insert(stripeSubscriptionPeriods).values({
				orgId: id, subscriptionId: `sub-${id}`, invoiceId: `in-${id}-${n}`, periodKey: `period-${n}`,
				periodStart: at(period.start), periodEnd: at(period.end), includedCredits: 100, consumedCredits: 0, status: period.status
			});
		}
		for (const [n, active] of org.channels.entries()) {
			await db.insert(channels).values({ id: `UC-${id}-${n}`, orgId: id, title: 'Channel', refreshTokenEnc: 'enc', active: active ? 1 : 0 });
		}
	}
	for (const member of world.members) await db.insert(memberships).values({ userId: member.user, orgId: member.org, role: member.role });
}

/** The billing rule: lifetime, a positive balance, or a paid period that has started and not yet ended. */
const isFunded = (org: World['orgs'][number]) =>
	org.plan === 'lifetime' || (org.credits ?? 0) > 0 || org.periods.some((period) => period.status === 'paid' && period.start <= 0 && period.end > 0);
const isListedOwned = (world: World, orgId: string) => world.members.some((m) => m.org === orgId && m.role === 'owner' && world.listed.includes(m.user));

test('on the hosted deployment the per-org gate, the unpaid list and the per-user answer agree with the billing rule', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, async (world) => {
			await seedWorld(world);
			mocks.env.UNLIMITED_ACCESS_EMAILS = world.listed.map(emailOf).join(',');
			const blocked: string[] = [];
			for (const [i, org] of world.orgs.entries()) {
				const id = ORGS[i];
				const unpaid = !isFunded(org) && !isListedOwned(world, id);
				expect(await ingestionBlock(id)).toBe(unpaid ? 'unpaid' : null);
				if (unpaid && org.channels.includes(true)) blocked.push(id);
			}
			const onListError = vi.fn();
			expect((await unpaidOrgIds(testDb().db, onListError)).sort()).toEqual(blocked);
			expect(onListError).not.toHaveBeenCalled();
			for (const userId of USERS) {
				const funded = world.members.some((m) => m.user === userId && (isFunded(world.orgs[ORGS.indexOf(m.org)]) || isListedOwned(world, m.org)));
				expect(await userIsFunded(userId)).toBe(funded);
			}
		})
	);
});

test('an unset or malformed list fails closed, and reports the cause once when it decides anything', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, fc.constantFrom(undefined, 'not-an-address', 'a@example.test,'), async (world, list) => {
			await seedWorld(world);
			mocks.env.UNLIMITED_ACCESS_EMAILS = list;
			const unfunded = world.orgs.flatMap((org, i) => (!isFunded(org) && org.channels.includes(true) ? [ORGS[i]] : []));
			const onListError = vi.fn();
			expect((await unpaidOrgIds(testDb().db, onListError)).sort()).toEqual(unfunded);
			expect(onListError.mock.calls.map(([cause]) => (cause as Error).message)).toEqual(unfunded.length ? [expect.stringContaining('UNLIMITED_ACCESS_EMAILS')] : []);
		}),
		{ numRuns: 100 }
	);
});

test('self-hosted blocks nobody and never reads funding or owners; an unset deployment mode throws', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, fc.uuid(), async (world, stranger) => {
			await seedWorld(world);
			mocks.env.MODERATY_DEPLOYMENT = 'self-hosted';
			mocks.env.UNLIMITED_ACCESS_EMAILS = undefined;
			const client = testDb().client;
			const execute = client.execute.bind(client);
			const executed: string[] = [];
			const spy = vi.spyOn(client, 'execute').mockImplementation((statement) => {
				executed.push(statementSql(statement));
				return execute(statement);
			});
			try {
				for (const id of [...ORGS, stranger]) expect(await ingestionBlock(id)).toBeNull();
				expect(await userIsFunded(stranger)).toBe(true);
				expect(await unpaidOrgIds(testDb().db, vi.fn())).toEqual([]);
			} finally {
				spy.mockRestore();
			}
			expect(executed.join('\n')).not.toMatch(/organizations|stripe_subscription_periods|memberships/);

			mocks.env.MODERATY_DEPLOYMENT = undefined;
			await expect(ingestionBlock(ORGS[0])).rejects.toThrow(UNSET_DEPLOYMENT);
			await expect(userIsFunded(stranger)).rejects.toThrow(UNSET_DEPLOYMENT);
			const list = unpaidOrgIds(testDb().db, vi.fn());
			// With no active channel there is nothing to decide.
			if (world.orgs.some((org) => org.channels.includes(true))) await expect(list).rejects.toThrow(UNSET_DEPLOYMENT);
			else expect(await list).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('a missing org throws before anything is claimed', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uuid(), async (orgId) => {
			await expect(ingestionBlock(orgId)).rejects.toThrow(`org not found: ${orgId}`);
			await expect(claimDryRunForOrg('UC-any', orgId, 'moderation')).rejects.toThrow(`org not found: ${orgId}`);
			expect(claimDryRun).not.toHaveBeenCalled();
		})
	);
});

const FEATURES: PreviewFeature[] = ['moderation', 'feedback'];
const featureArb = fc.constantFrom(...FEATURES);
const CHANNELS = ['UC-1', 'UC-2', 'UC-3'] as const;
const channelState = fc.record({ paused: fc.boolean(), busy: fc.boolean(), used: fc.subarray(FEATURES) });
const funding = fc.constantFrom('unpaid' as const, 'unpaid' as const, 'unpaid' as const, 'credits' as const, 'complimentary' as const, 'self-hosted' as const);

async function seedClaimants(paidBy: string, states: { paused: boolean; busy: boolean; used: PreviewFeature[] }[]): Promise<void> {
	await wipeTables(TABLES);
	const db = testDb().db;
	mocks.env.MODERATY_DEPLOYMENT = paidBy === 'self-hosted' ? 'self-hosted' : 'official-hosted';
	mocks.env.UNLIMITED_ACCESS_EMAILS = paidBy === 'complimentary' ? emailOf('user-1') : '';
	await db.insert(organizations).values(['org-1', 'org-2'].map((id) => ({ id, name: id, creditsRemaining: paidBy === 'credits' ? 5 : 0 })));
	await db.insert(users).values({ id: 'user-1', googleSub: 'sub-1', email: emailOf('user-1'), displayName: 'user-1' });
	await db.insert(memberships).values({ userId: 'user-1', orgId: 'org-1', role: 'owner' });
	for (const [i, state] of states.entries()) {
		await db.insert(channels).values({
			id: CHANNELS[i], orgId: 'org-1', title: 'Channel', refreshTokenEnc: 'enc', active: state.paused ? 0 : 1,
			leaseExpiresAt: state.busy ? at(DAY_MS) : null,
			moderationDryRunUsedAt: state.used.includes('moderation') ? at(-DAY_MS) : null,
			feedbackDryRunUsedAt: state.used.includes('feedback') ? at(-DAY_MS) : null
		});
	}
}

test('an unpaid hosted org gets one free dry run that only a started claim spends; everyone else claims the channel directly', async () => {
	await fc.assert(
		fc.asyncProperty(
			funding,
			fc.tuple(channelState, channelState, channelState),
			fc.array(fc.record({ channel: fc.constantFrom(...CHANNELS, 'UC-missing'), feature: featureArb }), { minLength: 1, maxLength: 8 }),
			async (paidBy, states, claims) => {
				await seedClaimants(paidBy, states);
				const model = new Map(CHANNELS.map((id, i) => [id as string, { ...states[i], used: new Set(states[i].used) }]));
				let spent = false;
				for (const claim of claims) {
					const channel = model.get(claim.channel);
					// What the channel itself would answer.
					const refusal = !channel ? 'channel not found' : channel.used.has(claim.feature) ? 'already used' : channel.paused ? 'is paused' : channel.busy ? 'is busy' : null;
					const result = await claimDryRunForOrg(claim.channel, 'org-1', claim.feature);
					const usesFreeRun = paidBy === 'unpaid';
					if (usesFreeRun && spent && !channel?.used.has(claim.feature)) {
						expect(result).toEqual({ status: 402, error: FREE_DRY_RUN_USED });
						// The log says who was refused, and for what.
						expect(console.warn).toHaveBeenLastCalledWith(expect.stringMatching(/\S/), { orgId: 'org-1', channelId: claim.channel, feature: claim.feature });
					} else if (refusal) {
						expect(result).toEqual({ status: channel ? 409 : 404, error: expect.stringContaining(refusal) });
					} else {
						expect(result).toMatchObject({ lease: at(60_000), identity: { orgId: 'org-1', refreshTokenEnc: 'enc' } });
						expect((result as { orgFreeRun?: boolean }).orgFreeRun).toBe(usesFreeRun ? true : undefined);
						channel!.busy = true;
						channel!.used.add(claim.feature);
						spent = usesFreeRun;
					}
					expect((await freeDryRunStampOf('org-1')) !== null).toBe(spent);
					expect(await freeDryRunStampOf('org-2')).toBeNull();
				}
			}
		),
		{ numRuns: 100 }
	);
});

test('claims started together for one unpaid org: exactly one wins', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.record({ channel: fc.constantFrom(...CHANNELS), feature: featureArb }), { minLength: 2, maxLength: 6 }), async (claims) => {
			const fresh = { paused: false, busy: false, used: [] };
			await seedClaimants('unpaid', [fresh, fresh, fresh]);
			const results = await Promise.all(claims.map((claim) => claimDryRunForOrg(claim.channel, 'org-1', claim.feature)));
			expect(results.filter((result) => 'lease' in result)).toHaveLength(1);
			for (const loser of results.filter((result) => !('lease' in result))) expect([402, 409]).toContain((loser as { status?: number }).status);
		}),
		{ numRuns: 100 }
	);
});

test('a reserved free run goes back when the claim fails, and a run that cannot go back is reported as lost', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('throws' as const, 'refuses' as const), fc.constantFrom('works' as const, 'throws' as const, 'matches nothing' as const), featureArb, async (claimFailure, release, feature) => {
			await seedClaimants('unpaid', [{ paused: false, busy: false, used: [] }]);
			const db = testDb().db;
			const failure = new Error('channel write failed');
			vi.mocked(claimDryRun).mockImplementationOnce(async () => {
				// A newer claim's stamp must never be cleared by this one.
				if (release === 'matches nothing') await db.update(organizations).set({ freeDryRunUsedAt: 'newer' }).where(eq(organizations.id, 'org-1'));
				if (claimFailure === 'throws') throw failure;
				return { status: 409 as const, error: 'refused by the channel' };
			});
			const update = db.update.bind(db);
			const spy = vi.spyOn(db, 'update').mockImplementation(((table: typeof organizations) => ({
				set: (values: { freeDryRunUsedAt?: string | null }) => {
					if (release === 'throws' && values.freeDryRunUsedAt === null) throw new Error('release write failed');
					return update(table).set(values);
				}
			})) as never);
			vi.mocked(console.error).mockClear();
			try {
				const claim = claimDryRunForOrg('UC-1', 'org-1', feature);
				const lost = release !== 'works';
				if (claimFailure === 'throws' && !lost) await expect(claim).rejects.toBe(failure);
				else {
					const result = (await claim) as { status: number; error: string; freeRunLost?: true };
					expect(result.status).toBe(claimFailure === 'throws' ? 500 : 409);
					expect(result.freeRunLost).toBe(lost ? true : undefined);
					expect(refusalMessage(result)).toBe(lost ? `${result.error} ${FREE_RUN_NOT_RETURNED}` : result.error);
				}
				expect(vi.mocked(console.error).mock.calls.length > 0).toBe(lost);
				// A lost run is logged with the org, so it can be given back by hand.
				for (const [message, details] of vi.mocked(console.error).mock.calls) {
					expect(message).toMatch(/\S/);
					expect(details).toMatchObject({ orgId: 'org-1' });
				}
			} finally {
				spy.mockRestore();
			}
			const stamp = await freeDryRunStampOf('org-1');
			if (release === 'works') expect(stamp).toBeNull();
			else expect(stamp).not.toBeNull();
		}),
		{ numRuns: 100 }
	);
});

test('a release clears only the stamp it was given, for that org alone', async () => {
	const stamp = fc.stringMatching(/^stamp-[ab]$/);
	await fc.assert(
		fc.asyncProperty(stamp, stamp, async (held, released) => {
			await wipeTables(TABLES);
			await testDb().db.insert(organizations).values(['org-1', 'org-2'].map((id) => ({ id, name: id, freeDryRunUsedAt: held })));
			expect(await releaseFreeDryRun('org-1', released)).toBe(held === released);
			expect(await freeDryRunStampOf('org-1')).toBe(held === released ? null : held);
			expect(await freeDryRunStampOf('org-2')).toBe(held);
		}),
		{ numRuns: 100 }
	);
});
