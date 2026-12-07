import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { copyText, fetchNextPage, rawLinkHref, readFailure } from './commentSearchClient';

const card = { id: 'c1', isReply: false, author: '@a', avatarUrl: null, publishedAt: '2026-12-06T10:00:00Z', text: 'zoo', likeCount: 1, replyCount: null, url: 'https://www.youtube.com/watch?v=x&lc=c1' };
const request = { videoId: 'jNQXAC9IVRw', query: 'zoo & more', pageToken: 'P2' };
const respond = (body: unknown, status = 200) => vi.fn(async (_input: string) => new Response(JSON.stringify(body), { status }));

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('fetchNextPage', () => {
	test('asks the endpoint for the next page with the video, search text and token', async () => {
		const fetcher = respond({ comments: [card], nextPageToken: 'P3' });
		expect(await fetchNextPage(request, fetcher)).toEqual({ ok: true, page: { comments: [card], nextPageToken: 'P3' } });
		const url = new URL(fetcher.mock.calls[0][0], 'https://x.example');
		expect(url.pathname).toBe('/api/tools/comment-search');
		expect(Object.fromEntries(url.searchParams)).toEqual({ v: 'jNQXAC9IVRw', q: 'zoo & more', pageToken: 'P2' });
	});

	test('passes a refusal through with its retry time', async () => {
		const fetcher = respond({ failure: { kind: 'rate_limited', retryAfterSeconds: 120 } }, 429);
		expect(await fetchNextPage(request, fetcher)).toEqual({ ok: false, failure: { kind: 'rate_limited', retryAfterSeconds: 120 } });
	});

	test('passes the daily video limit through instead of a generic failure', async () => {
		const fetcher = respond({ failure: { kind: 'video_limit' } }, 403);
		expect(await fetchNextPage(request, fetcher)).toEqual({ ok: false, failure: { kind: 'video_limit' } });
		expect(console.error).not.toHaveBeenCalled();
	});

	test.each([
		['an unknown failure kind', { failure: { kind: 'boom' } }, 500],
		['a body with no failure', { error: 'x' }, 502],
		['a page whose comments are malformed', { comments: [{ id: 1 }], nextPageToken: null }, 200],
		['a page with no comments array', { nextPageToken: null }, 200],
		['a page with a numeric token', { comments: [], nextPageToken: 3 }, 200]
	])('turns %s into a logged failure', async (_label, body, status) => {
		expect(await fetchNextPage(request, respond(body, status))).toEqual({ ok: false, failure: { kind: 'failed' } });
		expect(console.error).toHaveBeenCalled();
	});

	test('a request that never completes is a logged failure', async () => {
		const fetcher = vi.fn(async () => {
			throw new TypeError('offline');
		});
		expect(await fetchNextPage(request, fetcher)).toEqual({ ok: false, failure: { kind: 'failed' } });
		expect(console.error).toHaveBeenCalled();
	});

	test('a body that is not JSON is a logged failure', async () => {
		const fetcher = vi.fn(async () => new Response('<html>', { status: 502 }));
		expect(await fetchNextPage(request, fetcher)).toEqual({ ok: false, failure: { kind: 'failed' } });
	});
});

describe('readFailure', () => {
	test('drops a retry time that is not a positive number', () => {
		expect(readFailure({ failure: { kind: 'rate_limited', retryAfterSeconds: -4 } }, 429)).toEqual({ kind: 'rate_limited' });
		expect(readFailure({ failure: { kind: 'quota_exhausted' } }, 503)).toEqual({ kind: 'quota_exhausted' });
	});
});

describe('rawLinkHref', () => {
	test('puts the raw text in the v parameter', () => {
		expect(rawLinkHref('hello world')).toBe('/tools/youtube-comment-searcher/?v=hello+world');
	});
});

describe('copyText', () => {
	beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
	afterEach(() => vi.restoreAllMocks());

	test('copies through the clipboard and reports success', async () => {
		const writeText = vi.fn(async (_text: string) => {});
		expect(await copyText('https://moderaty.example/#q', { writeText }, 'the question link')).toBe(true);
		expect(writeText).toHaveBeenCalledWith('https://moderaty.example/#q');
		expect(console.error).not.toHaveBeenCalled();
	});

	test('a refused copy reports failure and logs what failed', async () => {
		const refusal = new Error('denied');
		const writeText = vi.fn(async (_text: string) => Promise.reject(refusal));
		expect(await copyText('x', { writeText }, 'the question link')).toBe(false);
		expect(console.error).toHaveBeenCalledWith('[comment-search] copying the question link failed:', refusal);
	});

	test('a browser without a clipboard reports failure and logs it', async () => {
		expect(await copyText('x', undefined, 'the link')).toBe(false);
		expect(console.error).toHaveBeenCalledWith('[comment-search] copying the link failed:', expect.any(Error));
	});
});
