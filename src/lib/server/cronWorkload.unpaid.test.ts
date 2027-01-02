import fc from 'fast-check';
import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchNewComments: vi.fn(), env: {} as Record<string, string | undefined> }));

// Only YouTube is mocked. The claim, the billing gate, the drain backstop, and the DB are real.
vi.mock('$env/dynamic/private', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$env/dynamic/private')>();
	return { env: Object.assign(mocks.env, actual.env, { DRY_RUN: 'false', ENCRYPTION_KEY: 'cron-unpaid-test-key', OPENAI_API_KEY: 'test-openai-key', MODERATY_DEPLOYMENT: 'official-hosted' }) };
});
vi.mock('$lib/server/youtube', async (original) => ({
	...(await original<typeof import('$lib/server/youtube')>()),
	fetchNewComments: mocks.fetchNewComments,
	refreshAccessToken: async () => 'access-token'
}));

import { countDbStatements, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { encrypt } from '$lib/server/crypto';
import { channels, memberships, organizations, stripeSubscriptionPeriods, users } from '$lib/server/db/schema';
import { claimCronWorkload, releaseCronWorkload } from './cronWorkload';
import { runChannel } from './pipeline/run';
import './testarbitraries';

const TABLES = ['cron_workload_state', 'channels', 'comments', 'organizations', 'memberships', 'users', 'credit_transactions', 'stripe_subscription_periods', 'audit_log', 'moderation_actions', 'rules', 'channel_allowed_handles'];
setupTestDb(TABLES);

const DAY = 86_400_000;
const at = (offset: number) => new Date(Date.now() + offset).toISOString();
const claimNow = (onGateError: (cause: unknown) => void = () => {}) => claimCronWorkload(Date.now() + 60_000, onGateError);
beforeEach(() => {
	mocks.env.UNLIMITED_ACCESS_EMAILS = '';
	mocks.fetchNewComments.mockReset().mockResolvedValue({ comments: [], nextPageToken: null, reachedCursor: true });
});
afterEach(() => vi.restoreAllMocks());

const FUNDING = ['none', 'none', 'credits', 'lifetime', 'paid period', 'complimentary', 'no org'] as const;
type Team = { funding: (typeof FUNDING)[number]; draining: boolean; ran: number };
const teamArb = fc.record({ funding: fc.constantFrom(...FUNDING), draining: fc.boolean(), ran: fc.integer({ min: 1, max: 3 }) });

/** One channel per team; channel UC<n> belongs to org-<n>, owned by owner<n>. */
async function arrange(teams: Team[]) {
	await wipeTables(TABLES);
	for (const [index, { funding, draining, ran }] of teams.entries()) {
		const orgId = `org-${index}`;
		if (funding !== 'no org') await testDb().db.insert(organizations).values({ id: orgId, name: orgId, plan: funding === 'lifetime' ? 'lifetime' : 'hosted', creditsRemaining: funding === 'credits' ? 5 : null });
		await testDb().db.insert(users).values({ id: `owner${index}`, googleSub: `sub-${index}`, email: `${funding === 'complimentary' ? 'listed' : 'other'}${index}@example.test`, displayName: 'Owner' });
		if (funding !== 'no org') await testDb().db.insert(memberships).values({ userId: `owner${index}`, orgId, role: 'owner' });
		if (funding === 'paid period') await testDb().db.insert(stripeSubscriptionPeriods).values({ orgId, subscriptionId: `sub-${index}`, invoiceId: `in-${index}`, periodKey: 'now', periodStart: at(-DAY), periodEnd: at(DAY) });
		await testDb().db.insert(channels).values({ id: `UC${index}`, userId: funding === 'no org' ? null : `owner${index}`, orgId: funding === 'no org' ? null : orgId, title: 'Channel', refreshTokenEnc: encrypt('refresh-token'), lastRunAt: at(-ran * DAY), dryRunBoundary: draining ? at(-30 * DAY) : null });
	}
	mocks.env.UNLIMITED_ACCESS_EMAILS = teams.map((_, index) => `listed${index}@example.test`).join(',');
}

test('an unpaid team’s channel is never picked for a live run unless it has a preview to finish', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(teamArb, { minLength: 1, maxLength: 4 }), fc.constantFrom('valid', 'valid', 'unset', 'malformed'), async (teams, list) => {
			await arrange(teams);
			if (list === 'unset') mocks.env.UNLIMITED_ACCESS_EMAILS = undefined;
			if (list === 'malformed') mocks.env.UNLIMITED_ACCESS_EMAILS = `listed0@example.test,private-entry`;
			const unpaid = (funding: Team['funding']) => funding === 'none' || (funding === 'complimentary' && list !== 'valid');
			const order = teams.map((team, index) => ({ ...team, id: `UC${index}` })).filter(({ funding, draining }) => draining || !unpaid(funding)).toSorted((a, b) => b.ran - a.ran || a.id.localeCompare(b.id));
			for (const expected of [...order, null]) {
				const onGateError = vi.fn();
				expect(await claimNow(onGateError)).toMatchObject(expected ? { kind: 'live', channel: { id: expected.id } } : { kind: 'none' });
				// Without a readable list nobody is complimentary, and the operator hears why, without the addresses.
				const asked = list !== 'valid' && teams.some(({ funding }) => funding === 'none' || funding === 'complimentary');
				expect(onGateError.mock.calls).toEqual(asked ? [[expect.any(Error)]] : []);
				if (asked) expect(onGateError.mock.calls[0][0].message).not.toMatch(/private-entry|example\.test/);
			}
		}),
		{ numRuns: 100 }
	);
});

test('an unpaid team’s leftover preview is picked once, reads nothing from YouTube, and is then cleared for good', async () => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	await fc.assert(
		fc.asyncProperty(fc.option(fc.stringMatching(/^page-[a-z]{3}$/), { nil: null, freq: 2 }), async (pageToken) => {
			await arrange([{ funding: 'none', draining: true, ran: 1 }]);
			await testDb().db.update(channels).set({ dryRunPageToken: pageToken });
			vi.mocked(console.warn).mockClear();
			const claim = await claimNow();
			expect(claim).toMatchObject({ kind: 'live', channel: { id: 'UC0' } });
			if (claim.kind !== 'live') throw new Error('expected a live claim');
			await runChannel('UC0', { deadline: Date.now() + 20_000, maxPages: 1 });
			await runChannel('UC0', { deadline: Date.now() + 20_000, forceDryRun: true, window: { boundary: claim.channel.dryRunBoundary!, pageToken } });
			await releaseCronWorkload(claim);
			expect(mocks.fetchNewComments).not.toHaveBeenCalled();
			expect(await testDb().db.select().from(channels).get()).toMatchObject({ dryRunBoundary: null, dryRunPageToken: null, leaseExpiresAt: null });
			expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('UC0'));
			expect(await claimNow()).toEqual({ kind: 'none' });
		}),
		{ numRuns: 100 }
	);
});

test('a claim takes the same number of statements however many teams are unpaid', async () => {
	const statements = async (teams: number) => {
		await arrange(Array.from({ length: teams }, () => ({ funding: 'none', draining: false, ran: 1 }) as const));
		return (await countDbStatements(testDb().db, () => claimNow())).count;
	};
	const one = await statements(1);
	await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 20 }), async (teams) => {
		expect(await statements(teams)).toBe(one);
	}), { numRuns: 100 });
});

test('a claim repeated because the database was busy neither reads the gate again nor leaves a trace of the first try', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom<Team['funding']>('credits', 'lifetime', 'paid period'), fc.integer({ min: 1, max: 3 }), fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 3 }), async (funding, ran, older) => {
			vi.restoreAllMocks();
			// Every unpaid channel has waited longer than the paid one, so each would be picked first if it counted.
			await arrange([{ funding, draining: false, ran }, ...older.map((extra) => ({ funding: 'none' as const, draining: false, ran: ran + extra }))]);
			mocks.env.UNLIMITED_ACCESS_EMAILS = 'private-entry';
			const transact = testDb().db.transaction.bind(testDb().db);
			const transaction = vi.spyOn(testDb().db, 'transaction').mockImplementationOnce((callback, config) =>
				transact(async (tx) => {
					await callback(tx);
					throw Object.assign(new Error('database is busy'), { code: 'SQLITE_BUSY' });
				}, config)
			);
			const onGateError = vi.fn();
			expect(await claimNow(onGateError)).toMatchObject({ kind: 'live', channel: { id: 'UC0', leaseExpiresAt: null } });
			expect(transaction).toHaveBeenCalledTimes(2);
			expect(onGateError).toHaveBeenCalledTimes(1);
			const rows = await testDb().db.select().from(channels).orderBy(asc(channels.id));
			expect(rows.map(({ leaseExpiresAt }) => leaseExpiresAt !== null)).toEqual([true, ...older.map(() => false)]);
		}),
		{ numRuns: 100 }
	);
});
