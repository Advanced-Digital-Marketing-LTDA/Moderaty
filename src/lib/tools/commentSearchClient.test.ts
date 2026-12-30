import * as fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { copyText, fetchNextPage, rawLinkHref, readFailure } from './commentSearchClient';
import type { SearchComment, SearchFailureKind } from './commentSearchTypes';

// Typed so that a new failure kind has to be listed here.
const KINDS = Object.keys({
	invalid_link: true,
	invalid_query: true,
	video_unavailable: true,
	comments_disabled: true,
	no_comments: true,
	youtube_refused: true,
	quota_exhausted: true,
	rate_limited: true,
	video_limit: true,
	not_configured: true,
	failed: true
} satisfies Record<SearchFailureKind, true>) as SearchFailureKind[];

const count = fc.option(fc.nat(), { nil: null });
const comment: fc.Arbitrary<SearchComment> = fc.record({
	id: fc.string(),
	isReply: fc.boolean(),
	author: fc.string(),
	avatarUrl: fc.option(fc.string(), { nil: null }),
	publishedAt: fc.string(),
	text: fc.string({ unit: 'grapheme' }),
	likeCount: count,
	replyCount: count,
	url: fc.string()
});
const page = fc.record({ comments: fc.array(comment, { maxLength: 4 }), nextPageToken: fc.option(fc.string(), { nil: null }) });
const request = fc.record({ videoId: fc.string(), query: fc.string({ unit: 'grapheme' }), pageToken: fc.string() });
const kind = fc.constantFrom(...KINDS);
const retryTime = fc.oneof(fc.integer({ min: 1, max: 100_000 }), fc.constantFrom(0, -4, undefined, null, '60', Number.MAX_VALUE));
const respond = (body: unknown, status: number) => vi.fn(async (_input: string) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
const logged = () => vi.mocked(console.error).mock.calls.length;

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

test('the next page is asked for with the video, search text and token, and returned as sent', async () => {
	await fc.assert(
		fc.asyncProperty(request, page, async (asked, answer) => {
			const fetcher = respond(answer, 200);
			const before = logged();
			expect(await fetchNextPage(asked, fetcher)).toEqual({ ok: true, page: answer });
			const url = new URL(fetcher.mock.calls[0][0], 'https://x.example');
			expect(url.pathname).toBe('/api/tools/comment-search');
			expect([...url.searchParams]).toEqual([['v', asked.videoId.toWellFormed()], ['q', asked.query.toWellFormed()], ['pageToken', asked.pageToken.toWellFormed()]]);
			expect(logged()).toBe(before);
		})
	);
});

/** A page with one field of the wrong type somewhere. */
const broken = fc.tuple(page, comment).chain(([answer, extra]) => {
	const wrong: Record<keyof SearchComment, unknown> = { id: 1, isReply: 'no', author: null, avatarUrl: 3, publishedAt: 0, text: ['x'], likeCount: '2', replyCount: false, url: null };
	return fc.oneof(
		fc.constantFrom(...(Object.keys(wrong) as (keyof SearchComment)[])).map((key) => ({ ...answer, comments: [...answer.comments, { ...extra, [key]: wrong[key] }] })),
		fc.constantFrom(null, 'x', 3, [null]).map((comments) => ({ ...answer, comments })),
		fc.constantFrom(undefined, 3, false).map((nextPageToken) => ({ ...answer, nextPageToken })),
		fc.constantFrom(null, [], 'not json', '<html>')
	);
});

test('a page the client cannot read is a logged failure, never a throw and never partly shown', async () => {
	await fc.assert(
		fc.asyncProperty(request, broken, async (asked, answer) => {
			const before = logged();
			expect(await fetchNextPage(asked, respond(answer, 200))).toEqual({ ok: false, failure: { kind: 'failed' } });
			expect(logged()).toBeGreaterThan(before);
		}),
		{ numRuns: 300 }
	);
	await fc.assert(
		fc.asyncProperty(request, fc.string(), async (asked, message) => {
			const before = logged();
			const offline = vi.fn(async (_input: string): Promise<Response> => {
				throw new TypeError(message);
			});
			expect(await fetchNextPage(asked, offline)).toEqual({ ok: false, failure: { kind: 'failed' } });
			expect(logged()).toBeGreaterThan(before);
		})
	);
});

test('a refusal is passed on with its kind and any real retry time; an unreadable one is a logged failure', async () => {
	await fc.assert(
		fc.asyncProperty(request, kind, retryTime, fc.integer({ min: 400, max: 599 }), async (asked, why, retryAfterSeconds, status) => {
			const before = logged();
			const real = typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0;
			const expected = real ? { kind: why, retryAfterSeconds } : { kind: why };
			const body = { failure: { kind: why, retryAfterSeconds } };
			expect(await fetchNextPage(asked, respond(body, status))).toEqual({ ok: false, failure: expected });
			expect(logged()).toBe(before);
		})
	);
	const unreadable = fc.oneof(
		fc.anything().filter((body) => !KINDS.includes((body as { failure?: { kind?: SearchFailureKind } } | null)?.failure?.kind as SearchFailureKind)),
		fc.string().filter((text) => !KINDS.includes(text as SearchFailureKind)).map((text) => ({ failure: { kind: text } }))
	);
	fc.assert(
		fc.property(unreadable, fc.integer({ min: 400, max: 599 }), (body, status) => {
			const before = logged();
			expect(readFailure(body, status)).toEqual({ kind: 'failed' });
			expect(logged()).toBeGreaterThan(before);
		})
	);
});

test('raw text from the link box reaches the server unchanged', () => {
	fc.assert(
		fc.property(fc.string({ unit: 'grapheme' }), fc.constantFrom(undefined, '/tools/other/'), (text, basePath) => {
			const url = new URL(rawLinkHref(text, basePath), 'https://x.example');
			expect(url.pathname).toBe(basePath ?? '/tools/youtube-comment-searcher/');
			expect([...url.searchParams]).toEqual([['v', text]]);
		})
	);
});

test('a copy succeeds only when the clipboard takes the text; otherwise it is reported and logged', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string(), fc.string(), fc.string(), async (text, what, why) => {
			const writeText = vi.fn(async (_text: string) => {});
			const before = logged();
			expect(await copyText(text, { writeText }, what)).toBe(true);
			expect(writeText.mock.calls).toEqual([[text]]);
			expect(logged()).toBe(before);
			const refusal = new Error(why);
			expect(await copyText(text, { writeText: () => Promise.reject(refusal) }, what)).toBe(false);
			expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining(what), refusal);
			expect(await copyText(text, undefined, what)).toBe(false);
			expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining(what), expect.any(Error));
			expect(logged()).toBe(before + 2);
		})
	);
});
