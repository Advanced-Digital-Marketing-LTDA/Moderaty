// Runs the whole chain: endpoint, search service, rate limit on a test database and the YouTube client.
// Only the network call to YouTube is faked.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setupTestDb } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: 'test-key' as string | undefined, ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' }));
vi.mock('$env/dynamic/private', () => ({ env }));
const fetchWithRetry = vi.hoisted(() => vi.fn<(input: URL, init?: RequestInit, deadline?: number) => Promise<Response>>());
vi.mock('$lib/server/http', () => ({ fetchWithRetry }));

import { COMMENT_SEARCH_LIMIT } from '$lib/tools/commentSearchLimits';
import { TEST_VIDEO_ID, threadItem, threadList, youtubeError } from '$lib/server/testyoutube';
import { GET } from './+server';

setupTestDb(['memberships', 'organizations', 'public_tool_rate_limits', 'public_tool_video_uses', 'stripe_subscription_periods', 'users']);

function get(search: string, ip = '203.0.113.7', user: { id: string } | null = null) {
	const event = { url: new URL(`https://preview.example/api/tools/comment-search${search}`), getClientAddress: () => ip, locals: { user } };
	return GET(event as Parameters<typeof GET>[0]);
}

const nextPage = (ip?: string) => get(`?v=${TEST_VIDEO_ID}&q=zoo&pageToken=P2`, ip);

beforeEach(() => {
	env.YOUTUBE_API_KEY = 'test-key';
	fetchWithRetry.mockImplementation(async () => threadList([threadItem('c9', 'the zoo is great')], 'P3'));
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	fetchWithRetry.mockReset();
});

describe('GET /api/tools/comment-search', () => {
	test('searches YouTube from the given page and returns the parsed comments, uncached', async () => {
		const response = await nextPage();
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		const body = await response.json();
		expect(body.nextPageToken).toBe('P3');
		expect(body.comments).toEqual([
			expect.objectContaining({ id: 'c9', isReply: false, author: '@author-c9', text: 'the zoo is great', likeCount: 3, replyCount: 0, avatarUrl: 'https://yt3.ggpht.com/c9=s48' })
		]);
		const requested = fetchWithRetry.mock.calls[0][0];
		expect(requested.pathname).toBe('/youtube/v3/commentThreads');
		expect(Object.fromEntries(requested.searchParams)).toMatchObject({ videoId: TEST_VIDEO_ID, searchTerms: 'zoo', pageToken: 'P2', key: 'test-key' });
	});

	test('without a page token it refuses and never calls YouTube', async () => {
		const response = await get(`?v=${TEST_VIDEO_ID}&q=zoo`);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ failure: { kind: 'invalid_query' } });
		expect(fetchWithRetry).not.toHaveBeenCalled();
	});

	test.each([
		['a bad video ID', `?v=nope&q=zoo&pageToken=P2`, 400, 'invalid_link'],
		['an empty search', `?v=${TEST_VIDEO_ID}&q=&pageToken=P2`, 400, 'invalid_query'],
		['a malformed page token', `?v=${TEST_VIDEO_ID}&q=zoo&pageToken=${encodeURIComponent('<script>')}`, 400, 'invalid_query']
	])('%s is refused before YouTube is called', async (_name, search, status, kind) => {
		const response = await get(search);
		expect(response.status).toBe(status);
		expect(await response.json()).toEqual({ failure: { kind } });
		expect(fetchWithRetry).not.toHaveBeenCalled();
	});

	test.each([
		['quotaExceeded', 403, 503, 'quota_exhausted'],
		['commentsDisabled', 403, 409, 'comments_disabled'],
		['videoNotFound', 404, 404, 'video_unavailable'],
		['badRequest', 400, 502, 'youtube_refused'],
		['backendError', 500, 502, 'failed']
	])('YouTube answering %s (HTTP %i) becomes HTTP %i %s', async (reason, youtubeStatus, status, kind) => {
		fetchWithRetry.mockImplementation(async () => youtubeError(youtubeStatus, reason));
		const response = await nextPage();
		expect(response.status).toBe(status);
		expect(await response.json()).toEqual({ failure: { kind } });
	});

	test('a deployment without a YouTube key fails loudly with HTTP 500 and never calls YouTube', async () => {
		env.YOUTUBE_API_KEY = undefined;
		const response = await nextPage();
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ failure: { kind: 'not_configured' } });
		expect(fetchWithRetry).not.toHaveBeenCalled();
		expect(console.error).toHaveBeenCalled();
	});

	test('a visitor past the limit gets HTTP 429 with Retry-After, while another visitor still gets through', async () => {
		for (let i = 0; i < COMMENT_SEARCH_LIMIT.requests; i++) expect((await nextPage()).status).toBe(200);
		const refused = await nextPage();
		expect(refused.status).toBe(429);
		const retryAfter = Number(refused.headers.get('retry-after'));
		expect(retryAfter).toBeGreaterThan(0);
		expect(retryAfter).toBeLessThanOrEqual(COMMENT_SEARCH_LIMIT.windowMinutes * 60);
		expect(await refused.json()).toEqual({ failure: { kind: 'rate_limited', retryAfterSeconds: retryAfter } });
		expect(fetchWithRetry).toHaveBeenCalledTimes(COMMENT_SEARCH_LIMIT.requests);
		expect((await nextPage('198.51.100.9')).status).toBe(200);
	});
});

describe('the daily video allowance on further pages', () => {
	const OTHER = ['aaaaaaaaaa1', 'aaaaaaaaaa2', 'aaaaaaaaaa3', 'aaaaaaaaaa4'];

	test('a page of a 4th video is refused with HTTP 403 video_limit and never reaches YouTube', async () => {
		for (const id of OTHER.slice(0, 3)) expect((await get(`?v=${id}&q=zoo&pageToken=P2`)).status).toBe(200);
		fetchWithRetry.mockClear();
		const refused = await get(`?v=${OTHER[3]}&q=zoo&pageToken=P2`);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({ failure: { kind: 'video_limit' } });
		expect(fetchWithRetry).not.toHaveBeenCalled();
		expect((await get(`?v=${OTHER[3]}&q=zoo&pageToken=P2`, '203.0.113.7', { id: 'user-1' })).status).toBe(200);
	});
});
