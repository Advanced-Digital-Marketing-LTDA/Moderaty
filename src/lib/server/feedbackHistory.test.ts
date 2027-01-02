import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	refreshAccessToken: vi.fn(async (_token: string, _deadline?: number) => 'access-token'),
	fetchNewComments: vi.fn()
}));

vi.mock('$lib/server/crypto', () => ({ decrypt: (value: string) => `plain:${value}` }));
vi.mock('$lib/server/youtube', () => ({ refreshAccessToken: mocks.refreshAccessToken, fetchNewComments: mocks.fetchNewComments }));

import { setupTestDb, testDb, wipeTables } from './testdb';
import { idArb, isoTimestampArb } from './testarbitraries';
import { channels, comments, feedbackHistoryComments } from './db/schema';
import { advanceFeedbackHistory, fetchFeedbackPage, pendingStoredFeedback } from './feedbackHistory';

const TABLES = ['comments', 'feedback_history_comments', 'channels'];
setupTestDb(TABLES);

const BOUNDARY = '2026-01-01T00:00:00.000Z';
type Channel = typeof channels.$inferSelect;
const channelRow = async () => (await testDb().db.select().from(channels).where(eq(channels.id, 'UC1')).get())!;

async function seedChannel(over: Partial<Channel> = {}): Promise<Channel> {
	await wipeTables(TABLES);
	await testDb().db.insert(channels).values({ id: 'UC1', userId: 'user-1', orgId: 'org-1', title: 'Channel', refreshTokenEnc: 'enc', feedbackEnabled: 1, feedbackHistoryBoundary: BOUNDARY, ...over });
	return channelRow();
}

beforeEach(() => {
	mocks.refreshAccessToken.mockClear();
	mocks.fetchNewComments.mockReset();
});

/** The same instant written with a +05:30 offset, which sorts differently as text. */
const withOffset = (iso: string) => new Date(Date.parse(iso) + 5.5 * 3_600_000).toISOString().replace('Z', '+05:30');
const sourceArb = fc.record({
	id: fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f'),
	text: fc.oneof(fc.string({ maxLength: 20 }), fc.string({ minLength: 495, maxLength: 510 })),
	publishedAt: fc.oneof(isoTimestampArb, isoTimestampArb.map(withOffset), fc.constant(BOUNDARY)),
	authorName: fc.constant('private author'),
	authorChannelId: fc.constant('private channel')
});

test('one page of history comes back oldest first, each comment once, capped, and without its author', async () => {
	const channel = await seedChannel();
	await fc.assert(
		fc.asyncProperty(fc.array(sourceArb, { maxLength: 8 }), fc.option(idArb, { nil: null }), fc.option(idArb, { nil: null }), fc.boolean(), fc.option(fc.nat(), { nil: undefined }), async (sources, pageToken, nextPageToken, reachedCursor, deadline) => {
			mocks.fetchNewComments.mockReset().mockResolvedValue({ comments: sources, nextPageToken, reachedCursor });
			mocks.refreshAccessToken.mockClear();

			const page = await fetchFeedbackPage(channel, BOUNDARY, pageToken, deadline);

			expect(mocks.refreshAccessToken.mock.calls).toEqual([['plain:enc', deadline]]);
			expect(mocks.fetchNewComments.mock.calls).toEqual([['UC1', 'access-token', BOUNDARY, { maxPages: 1, pageToken, deadline }]]);
			expect(new Set(page.batch.map(({ id }) => id))).toEqual(new Set(sources.map(({ id }) => id)));
			for (const [index, row] of page.batch.entries()) {
				const { id, text, publishedAt } = sources.find((source) => source.id === row.id)!;
				expect(row).toEqual({ id, text: text.slice(0, 500), publishedAt });
				if (index === 0) continue;
				const previous = page.batch[index - 1];
				const gap = Date.parse(publishedAt) - Date.parse(previous.publishedAt);
				expect(gap > 0 || (gap === 0 && previous.id < id)).toBe(true);
			}
			// The scan is over at the boundary or on the last page, and only then.
			expect(page.complete).toBe(reachedCursor || nextPageToken === null);
			expect(page.nextPageToken).toBe(page.complete ? null : nextPageToken);
		})
	);
});

test('a page over 100 comments is refused, never cut short', async () => {
	const channel = await seedChannel();
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.constantFrom(100, 101), fc.integer({ min: 95, max: 130 })), async (size) => {
			mocks.fetchNewComments.mockResolvedValue({ comments: Array.from({ length: size }, (_, index) => ({ id: `c${index}`, text: 'text', publishedAt: BOUNDARY })), nextPageToken: null, reachedCursor: false });
			const outcome = await fetchFeedbackPage(channel, BOUNDARY, null).then((page) => page.batch.length, (cause: Error) => cause.message);
			if (size <= 100) expect(outcome).toBe(size);
			else expect(outcome).toMatch(/exceeded 100 comments.*UC1/);
		})
	);
});

test('stored feedback is pending until a digest or a history scan covers it, and replies never are', async () => {
	const rowArb = fc.record({
		channelId: fc.constantFrom('UC1', 'UC1', 'UC1', 'UC2'),
		feedbackDigestedAt: fc.option(isoTimestampArb, { nil: null }),
		parentId: fc.option(idArb, { nil: null }),
		history: fc.constantFrom(null, null, 'UC1', 'UC2')
	});
	await fc.assert(
		fc.asyncProperty(fc.array(rowArb, { minLength: 1, maxLength: 12 }), async (rows) => {
			await wipeTables(TABLES);
			for (const [index, { history, ...row }] of rows.entries()) {
				const base = { id: `c${index}`, text: 'text', publishedAt: BOUNDARY };
				await testDb().db.insert(comments).values({ ...base, ...row, status: 'approved', decidedBy: 'ai' });
				if (history) await testDb().db.insert(feedbackHistoryComments).values({ ...base, channelId: history });
			}
			const pending = await testDb().db.select({ id: comments.id }).from(comments).where(pendingStoredFeedback('UC1')).all();
			const expected = rows.flatMap((row, index) => (row.channelId === 'UC1' && !row.feedbackDigestedAt && !row.parentId && row.history !== 'UC1' ? [`c${index}`] : []));
			expect(pending.map(({ id }) => id).sort()).toEqual(expected.sort());
		})
	);
});

const optional = (arb: fc.Arbitrary<string>) => fc.option(arb, { nil: null, freq: 2 });
const checkpointArb = fc.record({ feedbackHistoryPageToken: optional(idArb), feedbackHistoryScanId: optional(idArb), leaseExpiresAt: optional(isoTimestampArb), orgId: optional(idArb) });
const pageArb = fc.option(idArb, { nil: null }).map((nextPageToken) => ({ batch: [], nextPageToken, complete: nextPageToken === null }));
/** Everything another worker or the owner can change while a page is being analyzed. */
const CHANGES: Record<string, Partial<Channel>> = {
	paused: { active: 0 },
	feedbackDisabled: { feedbackEnabled: 0 },
	leaseStolen: { leaseExpiresAt: '2100-01-01T00:00:00.000Z' },
	movedToAnotherTeam: { orgId: 'org-other' },
	replantedWindow: { feedbackHistoryBoundary: '2025-06-01T00:00:00.000Z' },
	replantedScan: { feedbackHistoryScanId: 'scan-other' },
	pageAdvanced: { feedbackHistoryPageToken: 'page-other' }
};

test('advancing a history scan moves only its own checkpoint, and clears it whole when the scan is over', async () => {
	await fc.assert(
		fc.asyncProperty(checkpointArb, pageArb, async (checkpoint, page) => {
			const channel = await seedChannel({
				...checkpoint, userId: null, cursor: BOUNDARY, nextPageToken: 'moderation', scanCursor: 'scan', historyBoundary: BOUNDARY, historyNextPageToken: 'moderation-history',
				dryRunBoundary: BOUNDARY, dryRunPageToken: 'preview'
			});
			await testDb().db.insert(channels).values({ ...channel, id: 'UC2' });
			await advanceFeedbackHistory(testDb().db, channel, page);
			expect(await channelRow()).toEqual({
				...channel,
				...(page.complete ? { feedbackHistoryBoundary: null, feedbackHistoryPageToken: null, feedbackHistoryScanId: null } : { feedbackHistoryPageToken: page.nextPageToken })
			});
			expect(await testDb().db.select().from(channels).where(eq(channels.id, 'UC2')).get()).toEqual({ ...channel, id: 'UC2' });
		})
	);
});

test('a scan whose channel changed underneath it aborts and leaves the new state alone', async () => {
	await fc.assert(
		fc.asyncProperty(checkpointArb, pageArb, fc.constantFrom(...Object.keys(CHANGES)), async (checkpoint, page, change) => {
			const channel = await seedChannel({ ...checkpoint, userId: null });
			await testDb().db.update(channels).set(CHANGES[change]).where(eq(channels.id, 'UC1'));
			const changed = await channelRow();
			await expect(advanceFeedbackHistory(testDb().db, channel, page)).rejects.toThrow('checkpoint changed for channel UC1');
			expect(await channelRow()).toEqual(changed);
		})
	);
});

test('a channel with no scan in progress cannot be advanced', async () => {
	const channel = await seedChannel({ feedbackHistoryBoundary: null });
	const pageArb = fc.record({
		batch: fc.array(fc.record({ id: idArb, text: fc.string(), publishedAt: isoTimestampArb }), { maxLength: 4 }),
		nextPageToken: fc.option(idArb, { nil: null }),
		complete: fc.boolean()
	});
	await fc.assert(
		fc.asyncProperty(pageArb, async (page) => {
			await expect(advanceFeedbackHistory(testDb().db, channel, page)).rejects.toThrow('UC1 has no feedback history boundary');
			expect(await channelRow()).toEqual(channel);
		})
	);
});
