import { beforeEach, describe, expect, test, vi } from 'vitest';

const service = vi.hoisted(() => ({ loadCommentPage: vi.fn() }));
vi.mock('$lib/server/commentSearchService', () => service);

import { GET } from './+server';

const COMMENT = { id: 'c9', isReply: false, author: '@a', avatarUrl: null, publishedAt: '2026-12-06T10:00:00Z', text: 'zoo', likeCount: 1, replyCount: 0, url: 'u' };

function get(search: string) {
	const event = { url: new URL(`https://preview.example/api/tools/comment-search${search}`), getClientAddress: () => '203.0.113.7' };
	return (GET as unknown as (e: typeof event) => Promise<Response>)(event);
}

beforeEach(() => {
	service.loadCommentPage.mockReset().mockResolvedValue({ ok: true, value: { comments: [COMMENT], nextPageToken: null, skipped: 0 } });
});

describe('GET /api/tools/comment-search', () => {
	test('returns the next page for the visitor, uncached', async () => {
		const response = await get('?v=jNQXAC9IVRw&q=zoo&pageToken=P2');
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.json()).toEqual({ comments: [COMMENT], nextPageToken: null });
		expect(service.loadCommentPage).toHaveBeenCalledWith('203.0.113.7', { videoId: 'jNQXAC9IVRw', query: 'zoo', pageToken: 'P2' });
	});

	test('without a page token it refuses and calls nothing', async () => {
		const response = await get('?v=jNQXAC9IVRw&q=zoo');
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ failure: { kind: 'invalid_query' } });
		expect(service.loadCommentPage).not.toHaveBeenCalled();
	});

	test.each([
		['rate_limited', 429],
		['invalid_link', 400],
		['video_unavailable', 404],
		['comments_disabled', 409],
		['youtube_refused', 502],
		['quota_exhausted', 503],
		['not_configured', 500],
		['failed', 502]
	])('a %s failure answers HTTP %i with the failure in the body', async (kind, status) => {
		service.loadCommentPage.mockResolvedValue({ ok: false, failure: { kind } });
		const response = await get('?v=jNQXAC9IVRw&q=zoo&pageToken=P2');
		expect(response.status).toBe(status);
		expect(await response.json()).toEqual({ failure: { kind } });
	});

	test('a rate-limit refusal carries Retry-After', async () => {
		service.loadCommentPage.mockResolvedValue({ ok: false, failure: { kind: 'rate_limited', retryAfterSeconds: 42 } });
		const response = await get('?v=jNQXAC9IVRw&q=zoo&pageToken=P2');
		expect(response.headers.get('retry-after')).toBe('42');
	});
});
