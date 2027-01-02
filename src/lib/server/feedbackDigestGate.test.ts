import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	fetchNewComments: vi.fn(async () => ({ comments: [], nextPageToken: null, reachedCursor: true })),
	ingestionBlock: vi.fn(async (_orgId: string) => null as 'unpaid' | null)
}));

vi.mock('$env/dynamic/private', () => ({ env: { DRY_RUN: 'false', OPENAI_API_KEY: 'deployment-key' } }));
vi.mock('$lib/server/billing/ingestion', () => ({ ingestionBlock: mocks.ingestionBlock }));
vi.mock('$lib/server/crypto', () => ({ decrypt: (enc: string) => enc }));
vi.mock('$lib/server/youtube', () => ({ refreshAccessToken: async () => 'access-token', fetchNewComments: mocks.fetchNewComments }));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { idArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { channels, feedbackDigests } from '$lib/server/db/schema';
import { generateFeedbackDigest } from './feedbackDigest';

const TABLES = ['channels', 'feedback_digests', 'feedback_history_comments', 'comments'];
setupTestDb(TABLES);

test('an unpaid organization reaches neither YouTube nor the database, even on a forced run or a requested scan', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'info').mockImplementation(() => {});
	await fc.assert(
		fc.asyncProperty(fc.option(idArb, { nil: null }), fc.boolean(), fc.boolean(), async (orgId, unpaid, force) => {
			await wipeTables(TABLES);
			warn.mockClear();
			mocks.fetchNewComments.mockClear();
			mocks.ingestionBlock.mockClear().mockResolvedValue(unpaid ? 'unpaid' : null);
			await testDb().db.insert(channels).values({ id: 'UC1', orgId, title: 'Channel', refreshTokenEnc: 'enc', feedbackEnabled: 1, feedbackHistoryBoundary: '2025-01-01T00:00:00.000Z' });
			const before = await testDb().db.select().from(channels).all();
			const result = await generateFeedbackDigest('UC1', { force });
			// A channel nobody owns yet has no plan to check.
			expect(mocks.ingestionBlock.mock.calls).toEqual(orgId === null ? [] : [[orgId]]);
			const blocked = unpaid && orgId !== null;
			expect(mocks.fetchNewComments).toHaveBeenCalledTimes(blocked ? 0 : 1);
			expect(result).toEqual(blocked ? { status: 'deferred', reason: 'unpaid' } : { status: 'empty', historyRemaining: false });
			expect(warn.mock.calls).toEqual(blocked ? [[expect.stringMatching(new RegExp(`UC1.*${orgId}`))]] : []);
			expectInformativeLogs(warn);
			if (blocked) {
				expect(await testDb().db.select().from(channels).all()).toEqual(before);
				expect(await testDb().db.select().from(feedbackDigests).all()).toEqual([]);
			}
		})
	);
});
