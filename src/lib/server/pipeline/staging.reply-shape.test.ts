import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channels, comments, rules } from '$lib/server/db/schema';
import type { NewComment } from '$lib/server/youtube';
import { decideNewComments } from './scoring';
import { stageDecisions } from './staging';

const TABLES = ['comments', 'audit_log', 'moderation_actions', 'channels', 'rules', 'channel_allowed_handles'];
setupTestDb(TABLES);

beforeEach(() => vi.stubGlobal('fetch', async () => Response.json({ items: [] })));

// Runs the path a fetched page takes (dedupe, identity enrichment, decide, staging), which rebuilds each comment.
test('a fetched reply keeps its parent through to storage, and a top-level comment is stored without one', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 4 }), async (replyCounts) => {
			await wipeTables(TABLES);
			await testDb().db.insert(channels).values({ id: 'UC1', title: 'Channel', refreshTokenEnc: 'grant' });
			await testDb().db.insert(rules).values({ channelId: 'UC1', type: 'keyword', pattern: 'match', action: 'hold' });
			const comment = (id: string, parentId?: string): NewComment => ({ id, threadId: id, videoId: null, authorChannelId: `author-${id}`, authorName: 'Name', text: 'match', publishedAt: '2026-01-01T00:00:00Z', ...(parentId ? { parentId } : {}) });
			const fetched = replyCounts.flatMap((count, i) => [comment(`top${i}`), ...Array.from({ length: count }, (_, j) => comment(`top${i}.${j}`, `top${i}`))]);
			const batch = await decideNewComments('UC1', { comments: fetched, nextPageToken: null, reachedCursor: true }, { accessToken: 'token', toneLevel: 0, protections: { protectLgbtqia: 0, protectWomen: 0 } });
			expect(batch.decisions.map((decision) => 'parentId' in decision.comment)).toEqual(fetched.map((c) => 'parentId' in c));
			await stageDecisions('UC1', batch.decisions);
			const stored = await testDb().db.select().from(comments).all();
			expect(new Map(stored.map((row) => [row.id, row.parentId]))).toEqual(new Map(fetched.map((c) => [c.id, c.parentId ?? null])));
		}),
		{ numRuns: 100 }
	);
});
