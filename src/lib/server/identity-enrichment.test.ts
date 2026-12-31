import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';
import { setupTestDb } from './testdb';
import { prepareDecisionBatch } from './pipeline/scoring';
import type { NewComment } from './youtube';

setupTestDb(['comments', 'rules', 'channel_allowed_handles']);
beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));

const options = { accessToken: 'token', toneLevel: 0, protections: { protectLgbtqia: 0, protectWomen: 0 }, rescore: false, consumeCredits: false, orgId: null };

test('every fetched comment is copied with its author’s handle, and unreadable identities are reported', async () => {
	const authorArb = fc.record({ id: fc.stringMatching(/^[a-z]{3,10}$/), answer: fc.constantFrom('handle', 'none', 'broken') });
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(authorArb, { minLength: 1, maxLength: 8, selector: (author) => author.id }), async (authors) => {
			const page = authors.map(({ id }): NewComment => Object.freeze({ id: `c-${id}`, threadId: `c-${id}`, videoId: null, authorChannelId: id, authorName: 'Name', text: 'words', publishedAt: '2026-01-01T00:00:00Z' }));
			vi.stubGlobal('fetch', async () =>
				Response.json({ items: authors.flatMap(({ id, answer }) => (answer === 'none' ? [] : [{ id, snippet: answer === 'broken' ? null : { customUrl: `@${id}` } }])) })
			);
			const batch = await prepareDecisionBatch('owner', { comments: page, nextPageToken: null, reachedCursor: true }, options);
			// Frozen inputs: writing to them would have thrown.
			expect(batch.newComments).toEqual(page.map((comment, i) => ({ ...comment, authorHandle: authors[i].answer === 'handle' ? authors[i].id : null })));
			expect(batch.handleLookupError).toBe(authors.some((author) => author.answer === 'broken'));
		}),
		{ numRuns: 100 }
	);
});
