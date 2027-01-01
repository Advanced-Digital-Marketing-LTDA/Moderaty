import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ generateFeedbackDigest: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: { DRY_RUN: 'false' } }));
vi.mock('$lib/server/feedbackDigest', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/feedbackDigest')>()),
	generateFeedbackDigest: mocks.generateFeedbackDigest
}));

import { runFailureAction } from '$lib/runHealth';
import { DAY_MS, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { submit } from '$lib/server/testactions';
import { futureIsoArb, isoTimestampArb, pastIsoArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { channels } from '$lib/server/db/schema';
import { actions } from './+page.server';

const TABLES = ['channels'];
setupTestDb(TABLES);
const NOW = Date.now();
const SECRET = 'raw provider detail';

const channelArb = fc.record({
	feedbackEnabled: fc.constantFrom(1, 1, 1, 1, 0, null), feedbackCadence: fc.constantFrom('weekly', 'per_100', 'manual', 'manual', null),
	feedbackHistoryBoundary: fc.option(isoTimestampArb, { nil: null, freq: 2 }), lease: fc.option(pastIsoArb(NOW), { nil: null }), busyUntil: fc.option(futureIsoArb(NOW + 60_000), { nil: null, freq: 3 })
});
const resultArb = fc.oneof(
	fc.record({ status: fc.constant('complete'), findings: fc.integer({ min: 100, max: 199 }), commentsClassified: fc.integer({ min: 200, max: 299 }), historyRemaining: fc.boolean() }),
	fc.record({ status: fc.constant('empty'), historyRemaining: fc.boolean() }),
	fc.record({ status: fc.constantFrom('dry-run', 'skipped', 'throws') }),
	fc.record({ status: fc.constantFrom('deferred', 'failed'), reason: fc.constantFrom('credits', 'deadline', 'scoring', undefined) }),
	fc.record({ status: fc.constant('deferred'), reason: fc.constant('unpaid') })
);
const row = async () => (await testDb().db.select().from(channels).where(eq(channels.id, 'UC1')).get())!;

test('Generate now runs one digest under the channel’s claim and tells the owner what came of it and who retries', async () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	await fc.assert(
		fc.asyncProperty(channelArb, resultArb, fc.boolean(), async ({ lease, busyUntil, ...channel }, result, leaseLost) => {
			await wipeTables(TABLES);
			error.mockClear();
			await testDb().db.insert(channels).values({ id: 'UC1', userId: 'user-1', orgId: 'org-1', title: 'UC1', refreshTokenEnc: 'enc', ...channel, leaseExpiresAt: busyUntil ?? lease });
			const before = await row();
			const stolen = new Date(NOW + 2 * DAY_MS).toISOString();
			let held = '';
			mocks.generateFeedbackDigest.mockReset().mockImplementation(async () => {
				held = (await row()).leaseExpiresAt!;
				if (leaseLost) await testDb().db.update(channels).set({ leaseExpiresAt: stolen });
				if (result.status === 'throws') throw new Error(SECRET);
				return result;
			});
			const from = Date.now();
			const reply = await submit(actions.generate, { id: 'UC1' });
			const failed = (status: number, message: RegExp) => expect(reply).toEqual({ status, data: { scope: 'digest', error: expect.stringMatching(message) } });
			if (channel.feedbackEnabled !== 1 || busyUntil) {
				if (channel.feedbackEnabled !== 1) failed(400, /Enable/);
				else failed(409, /mid-scan/);
				expect(mocks.generateFeedbackDigest).not.toHaveBeenCalled();
				expect(await row()).toEqual(before);
				return;
			}
			expect(mocks.generateFeedbackDigest.mock.calls).toEqual([['UC1', { force: true, deadline: expect.any(Number) }]]);
			const { deadline } = mocks.generateFeedbackDigest.mock.calls[0][1];
			expect(deadline).toBeGreaterThan(from);
			expect(Date.parse(held)).toBeGreaterThan(deadline);
			// Another run's claim is not ours to release.
			expect(await row()).toEqual({ ...before, leaseExpiresAt: leaseLost ? stolen : null });

			// Nothing retries a manual channel, unless its history scan is still draining.
			const retry = channel.feedbackCadence === 'manual' && !channel.feedbackHistoryBoundary ? 'Generate now' : 'automatically';
			const reason = 'reason' in result ? result.reason : undefined;
			if (result.status === 'complete' || result.status === 'empty') {
				expect(reply).toEqual({ ok: true, scope: 'digest', message: expect.any(String) });
				if ('findings' in result) expect(reply.message).toMatch(new RegExp(`${result.findings}.*${result.commentsClassified}`));
				expect(/continues in the background|runs automatically/.test(String(reply.message))).toBe('historyRemaining' in result && result.historyRemaining);
			} else if (reason === 'unpaid') expect(reply).toEqual({ status: 402, data: { scope: 'digest', error: runFailureAction('unpaid') } });
			else if (result.status === 'deferred') failed(409, new RegExp(`${reason ?? 'busy'}.*${retry}`));
			else if (result.status === 'failed') failed(502, new RegExp(`${reason ?? 'error'}.*${retry}`));
			else if (result.status === 'throws') {
				failed(502, /failed/);
				expect(JSON.stringify(reply)).not.toContain(SECRET);
				expect(error.mock.calls).toEqual([[expect.any(String), 'UC1', expect.objectContaining({ message: SECRET })]]);
			} else failed(409, result.status === 'skipped' ? /paused/ : /dry-run mode/);
			expectInformativeLogs(error);
		}),
		{ numRuns: 300 }
	);
});
