import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channels, comments } from '$lib/server/db/schema';

import { load } from './+page.server';

const TABLES = ['channels', 'comments', 'moderation_actions'];
setupTestDb(TABLES);

test('a queued comment is marked as a reply exactly when it has a parent', async () => {
	const parents = fc.array(fc.option(fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/)), { minLength: 1, maxLength: 6 });
	await fc.assert(
		fc.asyncProperty(parents, async (list) => {
			await wipeTables(TABLES);
			await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 'One', refreshTokenEnc: 'enc' });
			await testDb().db.insert(comments).values(
				list.map((parentId, index) => ({ id: `c${index}`, channelId: 'UC1', text: 't', publishedAt: '2026-01-01T00:00:00.000Z', status: 'pending', decidedBy: 'ai', parentId }))
			);
			const { pending } = await load({ params: { id: 'UC1' }, locals: { user: TEST_OWNER } } as never);
			expect(Object.fromEntries(pending.map((row) => [row.id, row.isReply]))).toEqual(
				Object.fromEntries(list.map((parentId, index) => [`c${index}`, parentId !== null]))
			);
		}),
		{ numRuns: 100 }
	);
});
