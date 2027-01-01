import * as fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channels, comments, moderationActions } from '$lib/server/db/schema';

import { load } from './+page.server';

const TABLES = ['channels', 'comments', 'moderation_actions'];
setupTestDb(TABLES);

async function seedChannels() {
	await wipeTables(TABLES);
	await testDb().db.insert(channels).values([
		{ id: 'UCmine', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 'Mine', refreshTokenEnc: 'refresh-token-mine' },
		{ id: 'UCtheirs', userId: 'user-2', orgId: 'org-2', title: 'Theirs', refreshTokenEnc: 'refresh-token-theirs' }
	]);
}

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();
const queue = (id: string) => load({ params: { id }, locals: { user: TEST_OWNER } } as never);

const stored = fc.record({
	minute: fc.nat(100_000),
	channel: fc.constantFrom('UCmine', 'UCtheirs'),
	status: fc.constantFrom('pending', 'approved', 'held', 'rejected', 'deleted', 'restoring'),
	action: fc.option(fc.record({
		action: fc.constantFrom('hold', 'reject', 'delete', 'ban'),
		state: fc.constantFrom('pending', 'dispatched', 'completed', 'failed'),
		reason: fc.stringMatching(/^[a-z ]{1,20}$/)
	})),
	author: fc.stringMatching(/^[A-Z][a-z]{6,10}$/)
});

test('the queue holds exactly this channel’s pending comments, newest first, with their hold and nothing about who wrote them', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(stored, { selector: (comment) => comment.minute, maxLength: 8 }), async (list) => {
			await seedChannels();
			const rows = list.map((comment, index) => ({ ...comment, id: `c${index}` }));
			for (const { id, minute, channel, status, action, author } of rows) {
				await testDb().db.insert(comments).values({ id, channelId: channel, text: `text of ${id}`, publishedAt: at(minute), status, decidedBy: 'ai', authorName: author, authorChannelId: `UC${author}` });
				if (action) await testDb().db.insert(moderationActions).values({ commentId: id, channelId: channel, ...action });
			}

			const result = await queue('UCmine');

			const expected = rows
				.filter((comment) => comment.channel === 'UCmine' && comment.status === 'pending')
				.toSorted((a, b) => b.minute - a.minute)
				.map(({ id, minute, action }) => {
					// Only a hold says whether the comment is hidden.
					const hold = action?.action === 'hold' ? action : null;
					return { id, text: `text of ${id}`, publishedAt: at(minute), holdState: hold?.state ?? null, reason: hold?.reason ?? null, isReply: false };
				});
			// The whole payload: no author, and no channel secret.
			expect(result).toEqual({ ch: { id: 'UCmine', title: 'Mine' }, pending: expected });
		}),
		{ numRuns: 100 }
	);
});

test('a queue longer than the page holds only the newest hundred', async () => {
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.integer({ min: 90, max: 130 }), fc.constant(101)), async (count) => {
			await seedChannels();
			await testDb().db.insert(comments).values(
				Array.from({ length: count }, (_, index) => ({ id: `c${index}`, channelId: 'UCmine', text: 't', publishedAt: at(index), status: 'pending', decidedBy: 'ai' }))
			);
			const { pending } = await queue('UCmine');
			expect(pending.map((row) => row.id)).toEqual(Array.from({ length: Math.min(count, 100) }, (_, index) => `c${count - 1 - index}`));
		}),
		{ numRuns: 100 }
	);
});

test('another team’s channel reads as not found, and an outage asks the database nothing', async () => {
	await seedChannels();
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('UCtheirs', 'UCmissing'), async (id) => {
			await expect(queue(id)).rejects.toMatchObject({ status: 404 });
		}),
		{ numRuns: 100 }
	);
	const select = vi.spyOn(testDb().db, 'select');
	await fc.assert(
		fc.asyncProperty(fc.string(), async (id) => {
			const result = await load({ params: { id }, locals: { user: TEST_OWNER, dbDown: true } } as never);
			expect(result).toEqual({ ch: { id, title: '' }, pending: [], maintenance: true });
		})
	);
	expect(select).not.toHaveBeenCalled();
	select.mockRestore();
});
