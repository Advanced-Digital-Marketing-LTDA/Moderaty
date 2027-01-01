// A claimed preview: it runs against the channel row that claimed it, one page at
// a time. Only YouTube, the AI scorers and token decryption are faked.

import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = await vi.hoisted(async () => (await import('../pbt-support')).createPipelineMocks());

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/crypto', () => ({ decrypt: mocks.decrypt }));
vi.mock('$lib/server/moderation', async (importOriginal) =>
	(await import('../pbt-support')).moderationMockModule(importOriginal, mocks)
);
vi.mock('$lib/server/openaiKey', () => ({ resolveOpenAiKey: mocks.resolveOpenAiKey }));
vi.mock('$lib/server/youtube', async () => (await import('../pbt-support')).youtubeMockModule(mocks));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channels, organizations } from '$lib/server/db/schema';
import { scoreDeterministically } from '$lib/server/pbt-support';
import '$lib/server/testarbitraries';

import { runChannel } from './run';

const TABLES = ['moderation_actions', 'comments', 'audit_log', 'channels', 'stripe_subscription_periods', 'credit_transactions', 'organizations'];
const CHANNEL = 'UC1';
const CLAIM = { orgId: 'org-1', refreshTokenEnc: 'grant', leaseExpiresAt: '2099-01-01T00:00:00.000Z' };
const WINDOW = { boundary: '1970-01-01T00:00:00.000Z', pageToken: null };

setupTestDb(TABLES);

async function arrange(row: typeof CLAIM) {
	vi.restoreAllMocks();
	vi.resetAllMocks();
	await wipeTables(TABLES);
	vi.spyOn(console, 'info').mockImplementation(() => {});
	mocks.scoreComment.mockImplementation(scoreDeterministically);
	await testDb().db.insert(organizations).values({ id: row.orgId, name: 'Org' });
	await testDb().db.insert(channels).values({ id: CHANNEL, userId: 'owner-1', title: 'Channel', ...row });
}

test('a claimed preview of an unpaid organization reads one page and audits every comment on it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 100 }), fc.boolean(), async (size, more) => {
			await arrange(CLAIM);
			const page = Array.from({ length: size }, (_, i) => ({ id: `c${i}`, threadId: `c${i}`, videoId: null, authorChannelId: `author-${i}`, authorName: 'Ann', text: `words ${i}`, publishedAt: '2026-01-01T00:00:00.000Z' }));
			mocks.fetchNewComments.mockResolvedValue({ comments: page, nextPageToken: more ? 'page-2' : null, reachedCursor: !more });

			const result = await runChannel(CHANNEL, { forceDryRun: true, maxPages: 1, window: WINDOW, claim: CLAIM });

			expect(result).toMatchObject({ fetched: size, windowNextPageToken: more ? 'page-2' : null });
			expect(mocks.fetchNewComments).toHaveBeenCalledTimes(1);
			expect(mocks.fetchNewComments.mock.calls[0][3]).toMatchObject({ maxPages: 1 });
			expect(await testDb().db.select().from(auditLog).where(eq(auditLog.action, 'dry-run')).all()).toHaveLength(size);
		}),
		{ numRuns: 100 }
	);
});

test('a preview whose channel row changed after the claim asks YouTube nothing', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom('orgId', 'refreshTokenEnc', 'leaseExpiresAt'),
			fc.stringMatching(/^[a-z0-9]{1,12}$/),
			async (field, changed) => {
				await arrange({ ...CLAIM, [field]: changed });

				await expect(runChannel(CHANNEL, { forceDryRun: true, window: WINDOW, claim: CLAIM })).rejects.toThrow('changed under the dry-run claim');

				expect(mocks.refreshAccessToken).not.toHaveBeenCalled();
				expect(mocks.fetchNewComments).not.toHaveBeenCalled();
				expect(await testDb().db.select().from(auditLog).all()).toEqual([]);
			}
		)
	);
});
