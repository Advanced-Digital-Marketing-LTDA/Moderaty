import fc from 'fast-check';
import { expect, test } from 'vitest';
import '$lib/server/testarbitraries';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channels, comments } from '$lib/server/db/schema';
import { storedCommentIds } from './scoring';
import { stageOrAuditDecisions } from './staging';

const TABLES = ['comments', 'audit_log', 'moderation_actions', 'channels', 'channel_allowed_handles'];
setupTestDb(TABLES);

const idArb = fc.stringMatching(/^[a-z]{1,4}$/);

test('the stored-comment lookup returns exactly the asked ids that have a row', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(idArb, { maxLength: 8 }), fc.uniqueArray(idArb, { maxLength: 8 }), async (stored, asked) => {
			await wipeTables(TABLES);
			await testDb().db.insert(channels).values({ id: 'UC1', title: 'Channel', refreshTokenEnc: 'grant' });
			await stageOrAuditDecisions('UC1', stored.map((id) => ({
				comment: { id, threadId: id, videoId: null, authorChannelId: 'a', authorName: 'A', text: id, publishedAt: '2026-01-01T00:00:00.000Z' },
				status: 'held', decidedBy: 'rule', matchedRuleId: 1, aiScore: null, auditAction: 'hold', reason: 'rule', youtubeAction: 'hold'
			})), false);
			expect(await testDb().db.select().from(comments).all()).toHaveLength(stored.length);
			expect(await storedCommentIds(asked)).toEqual(new Set(asked.filter((id) => stored.includes(id))));
		}),
		{ numRuns: 100 }
	);
});
