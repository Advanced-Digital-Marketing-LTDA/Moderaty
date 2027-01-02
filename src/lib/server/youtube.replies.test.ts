import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';

vi.mock('$env/dynamic/private', () => ({ env: {} }));

import { fetchNewComments } from './youtube';

const CHANNEL = 'own-channel';
const CURSOR = Date.parse('2026-01-02T00:00:00.000Z');
// Provider quota decisions: lookup pages per thread, and lookups per call when no budget is given.
const PAGES_PER_THREAD = 5;
const DEFAULT_BUDGET = 10;

type Kind = 'other' | 'own' | 'malformed';
const BROKEN_REPLIES: ((id: string) => unknown)[] = [() => 'not-an-object', () => null, (id) => ({ id }), (id) => ({ id, snippet: { publishedAt: new Date(CURSOR).toISOString() } })];

function resource(id: string, author: string, publishedAt = CURSOR) {
	return { id, snippet: { textDisplay: `text ${id}`, publishedAt: new Date(publishedAt).toISOString(), authorChannelId: { value: author }, authorDisplayName: `name ${id}`, videoId: 'reply-video' } };
}

const replyArb = fc.record({ kind: fc.constantFrom<Kind>('other', 'other', 'own', 'malformed'), fault: fc.nat(BROKEN_REPLIES.length - 1) });
const threadArb = fc.record({
	replies: fc.array(replyArb, { maxLength: 8 }),
	embedded: fc.nat(8),
	repeatEmbedded: fc.boolean(),
	pageSize: fc.integer({ min: 1, max: 3 }),
	brokenParent: fc.integer({ min: 0, max: 4 }).map((n) => n === 0),
	age: fc.integer({ min: 0, max: 100_000 })
});
type Thread = typeof threadArb extends fc.Arbitrary<infer T> ? T : never;

const parentId = (t: number) => `p${t}`;
const replyId = (t: number, r: number) => `p${t}-r${r}`;
const raw = (t: number, r: number, reply: Thread['replies'][number]) =>
	reply.kind === 'malformed' ? BROKEN_REPLIES[reply.fault](replyId(t, r)) : resource(replyId(t, r), reply.kind === 'own' ? CHANNEL : `viewer-${r}`);

function item(t: number, publishedAt: number, broken: boolean, total: unknown, replies: unknown) {
	const top = resource(parentId(t), `viewer-${t}`, publishedAt) as { id: string; snippet: Record<string, unknown> };
	if (broken) delete top.snippet.textDisplay;
	return { id: `thread-${t}`, snippet: { videoId: `video-${t}`, topLevelComment: top, ...(total === undefined ? {} : { totalReplyCount: total }) }, ...(replies === undefined ? {} : { replies }) };
}

/** Serves one commentThreads page, then each thread's full reply list in pages, like comments.list does. */
function stubApi(items: unknown[], lists: unknown[][] = [], pageSizes: number[] = []) {
	const calls: URL[] = [];
	vi.stubGlobal('fetch', async (input: string) => {
		const url = new URL(input);
		calls.push(url);
		if (url.pathname.endsWith('/commentThreads')) return Response.json({ items });
		const t = Number(url.searchParams.get('parentId')!.slice(1));
		const page = Number(url.searchParams.get('pageToken') ?? 0);
		const size = pageSizes[t];
		const more = (page + 1) * size < lists[t].length;
		return Response.json({ items: lists[t].slice(page * size, (page + 1) * size), ...(more ? { nextPageToken: String(page + 1) } : {}) });
	});
	return calls;
}

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

test('every reply a thread reports is returned once, skipped as the channel’s own, or counted as shortfall, within the lookup limits', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(threadArb, { minLength: 1, maxLength: 7 }), fc.option(fc.integer({ min: 0, max: 14 }), { nil: undefined }), fc.nat(8), async (threads, budget, cut) => {
			const stop = Math.min(cut, threads.length);
			const lists = threads.map((thread, t) => thread.replies.map((reply, r) => raw(t, r, reply)));
			// A malformed reply is listed once, so the reported total stays the number of replies.
			const embedded = threads.map((thread, t) => {
				const shown = lists[t].slice(0, thread.embedded);
				return thread.repeatEmbedded ? [...shown, ...shown.filter((_, r) => thread.replies[r].kind !== 'malformed')] : shown;
			});
			const items = threads.map((thread, t) =>
				item(t, t < stop ? CURSOR + thread.age : CURSOR - 1 - thread.age, thread.brokenParent, thread.replies.length, embedded[t].length ? { comments: embedded[t] } : undefined)
			);
			const calls = stubApi(items, lists, threads.map((thread) => thread.pageSize));
			vi.mocked(console.warn).mockClear();
			const result = await fetchNewComments(CHANNEL, 'token', new Date(CURSOR).toISOString(), { includeReplies: true, ...(budget === undefined ? {} : { replyLookupBudget: budget }) });

			// The walk ends at the first intact comment older than the cursor.
			const end = threads.findIndex((thread, t) => t >= stop && !thread.brokenParent);
			const walked = threads.map((thread, t) => ({ thread, t })).filter(({ t }) => end === -1 || t < end);
			let remaining = budget ?? DEFAULT_BUDGET;
			const lookups: { t: number; page: string | null }[] = [];
			const incomplete: number[] = [];
			for (const { thread, t } of walked) {
				if (thread.brokenParent || thread.embedded >= thread.replies.length) continue;
				incomplete.push(t);
				const pages = Math.min(Math.ceil(thread.replies.length / thread.pageSize), PAGES_PER_THREAD, remaining);
				remaining -= pages;
				for (let page = 0; page < pages; page++) lookups.push({ t, page: page ? String(page) : null });
			}
			const sent = calls.slice(1);
			expect(sent.map((url) => ({ t: Number(url.searchParams.get('parentId')!.slice(1)), page: url.searchParams.get('pageToken') }))).toEqual(lookups);
			for (const url of sent) expect(Object.fromEntries(url.searchParams)).toMatchObject({ part: 'snippet', maxResults: '100', textFormat: 'plainText' });
			expect(calls[0].searchParams.get('part')).toBe('snippet,replies');
			expect(result.overflow).toEqual(incomplete.length ? { threads: incomplete.length, lookups: lookups.length } : undefined);

			const expected: unknown[] = [];
			let own = 0;
			for (const { thread, t } of walked) {
				if (thread.brokenParent) continue;
				const looked = lookups.filter((call) => call.t === t).length * thread.pageSize;
				expected.push({ id: parentId(t), threadId: `thread-${t}`, videoId: 'reply-video' });
				thread.replies.forEach((reply, r) => {
					if (!(r >= Math.max(thread.embedded, looked))) {
						if (reply.kind === 'own') own += 1;
						if (reply.kind === 'other') expected.push({ id: replyId(t, r), parentId: parentId(t), threadId: `thread-${t}`, videoId: `video-${t}` });
					}
				});
			}
			expect(result.comments.map(({ id, parentId: parent, threadId, videoId }) => (parent === undefined ? { id, threadId, videoId } : { id, parentId: parent, threadId, videoId }))).toEqual(expected);
			expect(result.ownRepliesSkipped ?? 0).toBe(own);

			const reported = walked.reduce((sum, { thread }) => sum + thread.replies.length, 0);
			const returned = result.comments.filter((comment) => comment.parentId).length;
			expect(returned + own + (result.replyShortfall ?? 0)).toBe(reported);
			expect(result).toMatchObject({ reachedCursor: end !== -1, nextPageToken: null });
			// With every comment readable, a warning means replies went unchecked.
			if (walked.every(({ thread }) => !thread.brokenParent && thread.replies.every((reply) => reply.kind !== 'malformed'))) expect(vi.mocked(console.warn).mock.calls.length > 0).toBe((result.replyShortfall ?? 0) > 0);
			expectInformativeLogs(console.warn);
			for (const key of ['replyShortfall', 'ownRepliesSkipped'] as const) if (key in result) expect(result[key]).toBeGreaterThan(0);
		}),
		{ numRuns: 300 }
	);
});

test('with no usable total or reply list nothing is looked up, and what cannot be checked is counted loudly', async () => {
	const totalArb = fc.oneof(fc.constant(undefined), fc.constantFrom(-1, 2.5, '3', null, 'many'), fc.nat(50));
	const containerArb = fc.oneof(fc.constant('list' as const), fc.constantFrom('garbage', 5, null, {}, { comments: 'nope' }));
	await fc.assert(
		fc.asyncProperty(totalArb, containerArb, fc.array(replyArb, { minLength: 1, maxLength: 5 }), fc.boolean(), async (total, container, replies, broken) => {
			const known = typeof total === 'number' && Number.isInteger(total) && total >= 0;
			const usable = container === 'list';
			// A readable list is only looked past when its total is unusable, or its parent is broken.
			const brokenParent = broken || (usable && known);
			const listed = replies.map((reply, r) => raw(0, r, reply));
			const calls = stubApi([item(0, CURSOR, brokenParent, total, usable ? { comments: listed } : container)]);
			vi.mocked(console.warn).mockClear();
			const result = await fetchNewComments(CHANNEL, 'token', null, { includeReplies: true });
			expect(calls).toHaveLength(1);
			expectInformativeLogs(console.warn);
			if (brokenParent) {
				// Only the reported total says how many replies went with it; one more warning says so, or says that it is unknown.
				expect(result.comments).toEqual([]);
				expect(result.replyShortfall ?? 0).toBe(known ? (total as number) : 0);
				expect(console.warn).toHaveBeenCalledTimes(2);
			} else {
				const kept = usable ? replies.flatMap((reply, r) => (reply.kind === 'other' ? [replyId(0, r)] : [])) : [];
				const unchecked = usable ? replies.filter((reply) => reply.kind === 'malformed').length : known ? (total as number) : 1;
				expect(result.comments.map((comment) => comment.id)).toEqual([parentId(0), ...kept]);
				expect(result.replyShortfall ?? 0).toBe(unchecked);
				expect(result.overflow).toBeUndefined();
				if (!known || !usable) expect(console.warn).toHaveBeenCalled();
			}
		})
	);
});

test('a total below what was found never cancels another thread’s unfetched replies', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.record({ found: fc.nat(4), total: fc.nat(4) }), { minLength: 2, maxLength: 5 }), async (threads) => {
			stubApi(threads.map(({ found, total }, t) => item(t, CURSOR, false, total, { comments: Array.from({ length: found }, (_, r) => resource(replyId(t, r), 'viewer')) })));
			const result = await fetchNewComments(CHANNEL, 'token', null, { includeReplies: true, replyLookupBudget: 0 });
			expect(result.replyShortfall ?? 0).toBe(threads.reduce((sum, { found, total }) => sum + Math.max(0, total - found), 0));
		})
	);
});

test('without includeReplies only top-level comments are asked for and returned', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(threadArb, { maxLength: 5 }), async (threads) => {
			const calls = stubApi(threads.map((thread, t) => item(t, CURSOR, false, thread.replies.length + 1, { comments: thread.replies.map((reply, r) => raw(t, r, reply)) })));
			const result = await fetchNewComments(CHANNEL, 'token', null);
			expect(calls.map((url) => url.searchParams.get('part'))).toEqual(['snippet']);
			expect(result.comments.map((comment) => comment.id)).toEqual(threads.map((_, t) => parentId(t)));
			expect(result.comments.filter((comment) => 'parentId' in comment)).toEqual([]);
			expect(Object.keys(result).sort()).toEqual(['comments', 'nextPageToken', 'reachedCursor']);
		}),
		{ numRuns: 100 }
	);
});

test('an unusable lookup budget or reply list page fails the call', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY), fc.constantFrom({ items: 'nope' }, {}, [], { items: [], nextPageToken: 4 }), async (replyLookupBudget, page) => {
			const untouched = stubApi([]);
			await expect(fetchNewComments(CHANNEL, 'token', null, { includeReplies: true, replyLookupBudget })).rejects.toThrow('replyLookupBudget');
			expect(untouched).toEqual([]);
			vi.stubGlobal('fetch', async (input: string) => Response.json(new URL(input).pathname.endsWith('/comments') ? page : { items: [item(0, CURSOR, false, 1, undefined)] }));
			await expect(fetchNewComments(CHANNEL, 'token', null, { includeReplies: true })).rejects.toThrow('comments.list');
		}),
		{ numRuns: 100 }
	);
});
