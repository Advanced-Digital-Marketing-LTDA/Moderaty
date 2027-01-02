import fc from 'fast-check';
import { asc, eq } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { OPENAI_API_KEY: 'deployment-key', DRY_RUN: 'false' } }));
vi.mock('$lib/server/crypto', () => ({ decrypt: (enc: string) => `decrypted:${enc}` }));
// Only the token refresh is replaced: the YouTube request itself is what the last test observes.
vi.mock('$lib/server/youtube', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/youtube')>()),
	refreshAccessToken: async () => 'access-token'
}));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { commentThreadItemArb } from '$lib/server/testarbitraries';
import { commentText, stubClassifier } from '$lib/server/testdigest';
import { channels, comments } from '$lib/server/db/schema';
import { PER_100_COUNT, digestDue, generateFeedbackDigest } from './feedbackDigest';
import { fetchFeedbackPage } from './feedbackHistory';

const TABLES = ['comments', 'channels', 'feedback_digests', 'feedback_findings', 'finding_evidence', 'feedback_history_comments'];
setupTestDb(TABLES);
afterEach(() => vi.unstubAllGlobals());

async function seedChannel(over: Partial<typeof channels.$inferInsert> = {}) {
	await wipeTables(TABLES);
	const [channel] = await testDb().db.insert(channels).values({ id: 'UC1', title: 'Channel', refreshTokenEnc: 'enc', feedbackEnabled: 1, ...over }).returning();
	return channel;
}
const text = (id: string) => commentText({ category: 'none', claim: '', hasAbuse: false }, id);
/** Stored rows awaiting a digest; replies are older, so a run that read them would read them first. */
async function store(topLevel: number, replies: number) {
	const row = (id: string, publishedAt: string, parentId: string | null) => ({ id, channelId: 'UC1', text: text(id), publishedAt, status: 'approved', decidedBy: 'ai', parentId });
	const rows = [...Array.from({ length: topLevel }, (_, index) => row(`top-${index}`, '2026-01-02T00:00:00.000Z', null)), ...Array.from({ length: replies }, (_, index) => row(`reply-${index}`, '2026-01-01T00:00:00.000Z', 'top-0'))];
	if (rows.length) await testDb().db.insert(comments).values(rows);
}

test('stored replies never bring a digest forward', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: PER_100_COUNT - 2, max: PER_100_COUNT + 1 }), fc.nat({ max: 5 }), async (topLevel, replies) => {
			const channel = await seedChannel({ feedbackCadence: 'per_100' });
			await store(topLevel, replies);
			expect(await digestDue(channel)).toBe(topLevel >= PER_100_COUNT);
		}),
		{ numRuns: 100 }
	);
});

test('a digest reads and covers every top-level comment and no reply, and finishes without them', async () => {
	await fc.assert(
		fc.asyncProperty(fc.nat({ max: 5 }), fc.nat({ max: 5 }), async (topLevel, replies) => {
			await seedChannel();
			await store(topLevel, replies);
			const { classified } = stubClassifier();
			const result = await generateFeedbackDigest('UC1', { force: true });
			expect(result).toMatchObject(topLevel ? { status: 'complete', commentsClassified: topLevel, commentsFailed: 0 } : { status: 'empty' });
			expect(classified.toSorted()).toEqual(Array.from({ length: topLevel }, (_, index) => text(`top-${index}`)));
			for (const row of await testDb().db.select().from(comments).orderBy(asc(comments.id)).all()) expect(row.feedbackDigestedAt !== null).toBe(row.parentId === null);
			// Replies left behind must not keep the channel due forever.
			expect((await testDb().db.select().from(channels).where(eq(channels.id, 'UC1')).get())!.feedbackLastDigestAt).not.toBeNull();
		})
	);
});

test('a history page asks YouTube for top-level comments only and drops any reply it is sent', async () => {
	const channel = await seedChannel();
	const threadArb = fc.record({ thread: commentThreadItemArb, replies: fc.array(commentThreadItemArb, { maxLength: 3 }), totalReplyCount: fc.nat({ max: 9 }) });
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(threadArb, { maxLength: 4, selector: ({ thread }) => thread.snippet.topLevelComment.id }), async (threads) => {
			const items = threads.map(({ thread, replies, totalReplyCount }) => ({
				...thread, snippet: { ...thread.snippet, totalReplyCount },
				replies: { comments: replies.map(({ snippet }, index) => ({ id: `reply-${index}`, snippet: { ...snippet.topLevelComment.snippet, parentId: thread.id } })) }
			}));
			const youtube = vi.fn(async (_url: string | URL) => new Response(JSON.stringify({ items })));
			vi.stubGlobal('fetch', youtube);
			const { batch } = await fetchFeedbackPage(channel, '2010-01-01T00:00:00.000Z', null);
			expect(batch.map(({ id }) => id).toSorted()).toEqual(threads.map(({ thread }) => thread.snippet.topLevelComment.id!).toSorted());
			const requests = youtube.mock.calls.map(([url]) => new URL(url));
			expect(requests.map(({ pathname, searchParams }) => [pathname, searchParams.get('part')])).toEqual([['/youtube/v3/commentThreads', 'snippet']]);
		})
	);
});
