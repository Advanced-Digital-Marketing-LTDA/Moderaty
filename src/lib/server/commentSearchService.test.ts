import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setupTestDb } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: 'test-key' as string | undefined, ENCRYPTION_KEY: 'test-encryption-key' }));
vi.mock('$env/dynamic/private', () => ({ env }));
const youtube = vi.hoisted(() => ({ fetchSearchVideo: vi.fn(), searchVideoComments: vi.fn() }));
vi.mock('$lib/server/commentSearch', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/commentSearch')>()),
	fetchSearchVideo: youtube.fetchSearchVideo,
	searchVideoComments: youtube.searchVideoComments
}));

import { CommentSearchError } from '$lib/server/commentSearch';
import { COMMENT_SEARCH_LIMIT } from '$lib/tools/commentSearchLimits';
import type { SearchVideo } from '$lib/tools/commentSearchTypes';
import { loadCommentPage, loadVideo, unsearchable } from './commentSearchService';

setupTestDb(['public_tool_rate_limits']);

const VIDEO: SearchVideo = { id: 'jNQXAC9IVRw', title: 't', channelTitle: 'c', thumbnailUrl: null, viewCount: 1, commentCount: 5, commentsDisabled: false };

beforeEach(() => {
	env.YOUTUBE_API_KEY = 'test-key';
	youtube.fetchSearchVideo.mockResolvedValue(VIDEO);
	youtube.searchVideoComments.mockResolvedValue({ comments: [], nextPageToken: null, skipped: 0 });
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	youtube.fetchSearchVideo.mockReset();
	youtube.searchVideoComments.mockReset();
});

describe('guarded YouTube requests', () => {
	test('passes the API key and a deadline about 15 seconds out', async () => {
		const before = Date.now();
		expect(await loadVideo('203.0.113.7', VIDEO.id)).toEqual({ ok: true, value: VIDEO });
		const [id, key, deadline] = youtube.fetchSearchVideo.mock.calls[0];
		expect([id, key]).toEqual([VIDEO.id, 'test-key']);
		expect(deadline).toBeGreaterThanOrEqual(before + 15_000);
		expect(deadline).toBeLessThanOrEqual(Date.now() + 15_000);
	});

	test('every request counts toward one limit per visitor; past it YouTube is not called', async () => {
		for (let i = 0; i < COMMENT_SEARCH_LIMIT.requests; i++) {
			const outcome = i % 2 ? await loadVideo('203.0.113.7', VIDEO.id) : await loadCommentPage('203.0.113.7', { videoId: VIDEO.id, query: 'q', pageToken: null });
			expect(outcome.ok).toBe(true);
		}
		youtube.fetchSearchVideo.mockClear();
		const refused = await loadVideo('203.0.113.7', VIDEO.id);
		expect(refused).toMatchObject({ ok: false, failure: { kind: 'rate_limited' } });
		expect(refused.ok === false && refused.failure.retryAfterSeconds).toBeGreaterThan(0);
		expect(youtube.fetchSearchVideo).not.toHaveBeenCalled();
		expect((await loadVideo('198.51.100.2', VIDEO.id)).ok).toBe(true);
	});

	test('a missing API key fails before anything is counted or fetched', async () => {
		env.YOUTUBE_API_KEY = undefined;
		expect(await loadVideo('203.0.113.7', VIDEO.id)).toEqual({ ok: false, failure: { kind: 'not_configured' } });
		expect(youtube.fetchSearchVideo).not.toHaveBeenCalled();
	});

	test('a search failure comes back as its kind', async () => {
		youtube.searchVideoComments.mockRejectedValue(new CommentSearchError('quota_exhausted', 'quota'));
		expect(await loadCommentPage('203.0.113.7', { videoId: VIDEO.id, query: 'q', pageToken: null })).toEqual({ ok: false, failure: { kind: 'quota_exhausted' } });
	});

	test('an unexpected error is logged and shown as a generic failure', async () => {
		youtube.fetchSearchVideo.mockRejectedValue(new TypeError('boom'));
		expect(await loadVideo('203.0.113.7', VIDEO.id)).toEqual({ ok: false, failure: { kind: 'failed' } });
		expect(console.error).toHaveBeenCalledWith('[comment-search] request failed unexpectedly:', expect.any(TypeError));
	});
});

describe('unsearchable', () => {
	test('comments off, then no comments, else searchable', () => {
		expect(unsearchable({ ...VIDEO, commentsDisabled: true, commentCount: null })).toEqual({ kind: 'comments_disabled' });
		expect(unsearchable({ ...VIDEO, commentCount: 0 })).toEqual({ kind: 'no_comments' });
		expect(unsearchable(VIDEO)).toBeNull();
	});
});
