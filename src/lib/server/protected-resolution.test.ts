import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';
import { setupTestDb, testDb, wipeTables } from './testdb';
import { channelAllowedHandles } from './db/schema';
import { loadProtectedAuthors } from './allowlist';
import { HandleNotFoundError } from './youtube';

setupTestDb(['channel_allowed_handles']);

const PEOPLE = ['ann', 'bob', 'cat', 'dan', 'eve'];
// Each page names some authors, and reports the handle of some of them.
const pageArb = fc.record({ authors: fc.subarray(PEOPLE, { minLength: 1 }), known: fc.subarray(PEOPLE) });

const idOf = <T>(person: T) => `id-${person}`;

test('across pages, a protected author on the page is always found, and nothing is looked up while the page answers', async () => {
	await fc.assert(
		fc.asyncProperty(fc.subarray(PEOPLE, { minLength: 1 }), fc.array(pageArb, { minLength: 1, maxLength: 4 }), async (protectedPeople, pages) => {
			await wipeTables(['channel_allowed_handles']);
			for (const person of protectedPeople) await testDb().db.insert(channelAllowedHandles).values({ channelId: 'mine', handle: `handle-${person}`, createdAt: '2026-01-01T00:00:00.000Z' });
			let previous: Awaited<ReturnType<typeof loadProtectedAuthors>> | undefined;
			for (const page of pages) {
				const handles = new Map(page.authors.filter((person) => page.known.includes(person)).map((person) => [idOf(person), `handle-${person}`]));
				const resolve = vi.fn(async (handle: string) => {
					const person = handle.slice('handle-'.length);
					if (!PEOPLE.includes(person)) throw new HandleNotFoundError();
					return idOf(person);
				});
				const result = await loadProtectedAuthors('mine', testDb().db, page.authors.map((person) => idOf(person)), handles, resolve, previous);
				for (const person of protectedPeople.filter((p) => page.authors.includes(p))) expect(result.byChannelId.get(idOf(person))).toBe(`handle-${person}`);
				expect(result.unresolved).toBe(false);
				expect(result.observedAuthorIds).toEqual(new Set(page.authors.map((person) => idOf(person))));
				if (page.authors.every((person) => handles.has(idOf(person)))) expect(resolve).not.toHaveBeenCalled();
				previous = result;
			}
		}),
		{ numRuns: 100 }
	);
});
