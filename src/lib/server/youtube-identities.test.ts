import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';
import { YoutubeLookupError, fetchAuthorHandles, fetchCommentAuthorIds, resolveHandleChannelId } from './youtube';

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

test('a refused handle lookup keeps the provider’s status and detail for the server', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(400, 401, 403, 404), fc.stringMatching(/^[a-z-]{4,30}$/), async (status, detail) => {
			vi.stubGlobal('fetch', async () => new Response(detail, { status }));
			const error = await resolveHandleChannelId('handle', 'token').catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(YoutubeLookupError);
			expect(error).toMatchObject({ httpStatus: status, message: expect.stringContaining(detail) });
		}),
		{ numRuns: 100 }
	);
});

const snippets = {
	handle: (id: string) => ({ title: 'Someone Else', customUrl: `@Handle_${id}` }),
	legacy: (id: string) => ({ title: `@Handle_${id}`, customUrl: `Handle_${id}` }),
	short: () => ({ customUrl: '@ab' }),
	long: () => ({ customUrl: `@${'a'.repeat(31)}` }),
	spaced: () => ({ customUrl: '@not a handle' }),
	none: () => ({ title: '@title_only' }),
	author: (id: string) => ({ authorChannelId: { value: `UC${id}` }, authorDisplayName: 'Someone' }),
	padded: (id: string) => ({ authorChannelId: { value: ` UC${id}` } }),
	bare: (id: string) => ({ authorChannelId: `UC${id}` }),
	nulled: () => ({ authorChannelId: null }),
	numbered: () => ({ authorChannelId: { value: 7 } })
};
const specArb = fc.record({
	id: fc.stringMatching(/^[a-z0-9]{1,8}$/),
	answer: fc.constantFrom(...(Object.keys(snippets) as (keyof typeof snippets)[]), 'missing' as const, 'broken' as const, 'unasked' as const)
});

/** Answers an identity list call with one item per asked id, shaped as that id's spec says. */
function stubIdentities(specs: { id: string; answer: keyof typeof snippets | 'missing' | 'broken' | 'unasked' }[]) {
	const byId = new Map(specs.map((spec) => [spec.id, spec.answer]));
	const batches: string[][] = [];
	const paths = new Set<string>();
	vi.stubGlobal('fetch', async (input: string) => {
		const url = new URL(input);
		paths.add(url.pathname);
		expect(url.searchParams.get('part')).toBe('snippet');
		expect(url.searchParams.get('maxResults')).toBe('50');
		const batch = url.searchParams.get('id')!.split(',');
		batches.push(batch);
		const items = batch.flatMap((id): { id: string; snippet: unknown }[] => {
			const answer = byId.get(id)!;
			if (answer === 'missing') return [];
			if (answer === 'broken') return [{ id, snippet: null }];
			if (answer === 'unasked') return [{ id: `${id}-other`, snippet: snippets.handle(id) }];
			return [{ id, snippet: snippets[answer](id) }];
		});
		return Response.json({ items });
	});
	return { batches, paths, byId };
}

const askedArb = fc.tuple(fc.uniqueArray(specArb, { selector: (spec) => spec.id, maxLength: 120, size: 'max' }), fc.array(fc.nat(), { maxLength: 10 }));

test('identities come only from the asked ids’ own snippets, each asked once in batches of 50', async () => {
	await fc.assert(
		fc.asyncProperty(askedArb, async ([specs, repeats]) => {
			// Repeated and empty ids are asked about once or not at all.
			const asked = [...specs.map((spec) => spec.id), '', ...(specs.length ? repeats.map((n) => specs[n % specs.length].id) : [])];
			const unusable = specs.filter((spec) => spec.answer === 'broken' || spec.answer === 'unasked').length;
			for (const [lookup, resource, wanted, value] of [
				[fetchAuthorHandles, 'channels', 'handle', (id: string) => `handle_${id}`],
				[fetchCommentAuthorIds, 'comments', 'author', (id: string) => `UC${id}`]
			] as const) {
				const api = stubIdentities(specs);
				vi.mocked(console.warn).mockClear();
				const result: Map<string, string> & { skippedItems?: number } = await lookup(asked, 'token');
				expect(api.batches).toEqual(Array.from({ length: Math.ceil(specs.length / 50) }, (_, i) => specs.slice(i * 50, (i + 1) * 50).map((spec) => spec.id)));
				for (const path of api.paths) expect(path).toBe(`/youtube/v3/${resource}`);
				// A three-character handle is the shortest YouTube allows, so a very short id still makes one.
				expect([...result]).toEqual(specs.filter((spec) => spec.answer === wanted).map((spec) => [spec.id, value(spec.id)]));
				expect(vi.mocked(console.warn).mock.calls.length > 0).toBe(unusable > 0);
				if (lookup === fetchAuthorHandles) expect(result.skippedItems ?? 0).toBe(unusable);
			}
		}),
		{ numRuns: 100 }
	);
});

test('an identity list without items fails the lookup', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('{}', '[]', '{"items":{}}', 'not json'), async (body) => {
			vi.stubGlobal('fetch', async () => new Response(body));
			await expect(fetchAuthorHandles(['a'], 'token')).rejects.toThrow();
			await expect(fetchCommentAuthorIds(['a'], 'token')).rejects.toThrow();
		}),
		{ numRuns: 100 }
	);
});
