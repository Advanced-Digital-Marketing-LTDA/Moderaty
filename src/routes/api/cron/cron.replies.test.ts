// The reply recheck as a tick runs it: the real claim, gate and checkpoint, with only the live run and YouTube faked.
import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channels } from '$lib/server/db/schema';
import { encrypt } from '$lib/server/crypto';
import { REPLY_SWEEP_INTERVAL_MS, REPLY_SWEEP_MIN_REMAINING_MS, REPLY_SWEEP_SUB_DEADLINE_MS } from '$lib/server/pipeline/replySweep';
import { channelRun, cronEvent } from '$lib/server/cronTestSupport';
import '$lib/server/testarbitraries';

const mocks = vi.hoisted(() => ({
	env: { CRON_SECRET: 'synthetic-cron-secret', DRY_RUN: 'false', ENCRYPTION_KEY: 'synthetic-key' } as Record<string, string | undefined>,
	runChannel: vi.fn(), refresh: vi.fn(), fetchComments: vi.fn()
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/pipeline', () => ({ runChannel: mocks.runChannel }));
vi.mock('$lib/server/youtube', async (original) => ({ ...(await original<object>()), refreshAccessToken: mocks.refresh, fetchNewComments: mocks.fetchComments }));
vi.mock('$lib/server/feedbackDigest', async (original) => ({ ...(await original<object>()), generateFeedbackDigest: vi.fn(async () => ({ status: 'skipped' })) }));
vi.mock('$lib/server/welcomeEmail', () => ({ sweepWelcomeEmails: vi.fn(async () => null) }));
vi.mock('$lib/server/contactNotification', () => ({ retryContactNotifications: vi.fn(async () => null) }));
vi.mock('$lib/server/signupAlert', () => ({ sendDueSignupAlert: vi.fn(async () => null) }));
vi.mock('$lib/server/billing/autotopup', () => ({ sweepAutoTopUp: vi.fn(async () => 0) }));
vi.mock('$lib/server/zeroCredits', () => ({ sweepZeroCreditAccounts: vi.fn(async () => null), ZERO_CREDIT_SWEEP_BATCH: 25 }));
vi.mock('$lib/server/billing/ledger', async (original) => ({ ...(await original<object>()), sweepStalePendingReversals: vi.fn(async () => 0) }));

import { GET } from './+server';

const TABLES = ['cron_workload_state', 'feedback_digests', 'channels', 'organizations'];
setupTestDb(TABLES);

const START = Date.parse('2026-09-01T12:00:00.000Z');
const BUDGET = 20_000;
const SINCE = new Date(START - 3_600_000).toISOString();
const DEADLINE = START + BUDGET;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'], now: START });
	for (const method of ['info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); });

test('a token is fetched, and YouTube asked, only when the recheck is due and has time; its outcome never changes the live run\'s health', async () => {
	const caseArb = fc.record({
		dry: fc.nat({ max: 5 }).map((n) => n === 0), history: fc.nat({ max: 5 }).map((n) => n === 0),
		remaining: fc.oneof({ weight: 3, arbitrary: fc.integer({ min: REPLY_SWEEP_MIN_REMAINING_MS, max: BUDGET }) }, { weight: 1, arbitrary: fc.nat({ max: REPLY_SWEEP_MIN_REMAINING_MS - 1 }) }, { weight: 1, arbitrary: fc.constantFrom(REPLY_SWEEP_MIN_REMAINING_MS - 1, REPLY_SWEEP_MIN_REMAINING_MS) }),
		checked: fc.constantFrom(null, null, 0, REPLY_SWEEP_INTERVAL_MS / 2, REPLY_SWEEP_INTERVAL_MS * 2), refreshFails: fc.boolean()
	});
	await fc.assert(
		fc.asyncProperty(caseArb, async ({ dry, history, remaining, checked, refreshFails }) => {
			vi.setSystemTime(START);
			await wipeTables(TABLES);
			for (const mock of [mocks.runChannel, mocks.refresh, mocks.fetchComments]) mock.mockReset();
			mocks.env.DRY_RUN = String(dry);
			const replySweepLastAt = checked === null ? null : new Date(START - checked).toISOString();
			await testDb().db.insert(channels).values({ id: 'UC', title: 'Channel', refreshTokenEnc: encrypt('grant'), moderateRepliesSince: SINCE, replySweepLastAt, historyBoundary: history ? SINCE : null });
			mocks.runChannel.mockImplementation(async () => {
				vi.setSystemTime(DEADLINE - remaining);
				return channelRun();
			});
			if (refreshFails) mocks.refresh.mockRejectedValue(new Error('private-detail'));
			else mocks.refresh.mockResolvedValue('access');
			mocks.fetchComments.mockResolvedValue({ comments: [], nextPageToken: null, reachedCursor: true });

			const response = await GET(cronEvent({ authorization: 'Bearer synthetic-cron-secret' }));

			const body = await response.json();
			const { replySweep, replySweepError } = body.results.UC;
			const now = new Date(DEADLINE - remaining).toISOString();
			const refusal = history ? 'history-running' : dry ? 'dry-run' : remaining < REPLY_SWEEP_MIN_REMAINING_MS ? 'no-time' : null;
			const waiting = checked !== null && checked < REPLY_SWEEP_INTERVAL_MS;
			const due = refusal === null && !waiting;
			expect(mocks.refresh.mock.calls).toEqual(due ? [['grant', DEADLINE]] : []);
			expect(mocks.fetchComments).toHaveBeenCalledTimes(due && !refreshFails ? 1 : 0);
			if (due && !refreshFails) expect(mocks.fetchComments).toHaveBeenCalledWith('UC', 'access', SINCE, expect.objectContaining({ includeReplies: true, pageToken: null, deadline: Math.min(DEADLINE, DEADLINE - remaining + REPLY_SWEEP_SUB_DEADLINE_MS) }));
			expect(replySweepError).toEqual(due && refreshFails ? expect.stringContaining('operation=reply_recheck') : undefined);
			expect(JSON.stringify(body)).not.toContain('private-detail');
			if (!due) expect(replySweep).toMatchObject(refusal ? { status: 'skipped', reason: refusal } : { status: 'idle' });
			else if (!refreshFails) expect(replySweep).toMatchObject({ status: 'finished', fetched: 0, ownRepliesSkipped: 0 });
			// A refused check writes nothing; one that could not get a token stays open at its start.
			const row = await testDb().db.select().from(channels).get();
			expect(row).toMatchObject({ replySweepLastAt: due ? now : replySweepLastAt, replySweepBoundary: due && refreshFails ? SINCE : null, lastRunStatus: 'success', lastRunError: null, leaseExpiresAt: null });
			expect(body.ok).toBe(true);
		}),
		{ numRuns: 200 }
	);
});
