import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setupTestDb, testDb } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: 'test-key' as string | undefined, ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' }));
vi.mock('$env/dynamic/private', () => ({ env }));
const youtube = vi.hoisted(() => ({ fetchSearchVideo: vi.fn(), searchVideoComments: vi.fn() }));
vi.mock('$lib/server/commentSearch', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/commentSearch')>()),
	fetchSearchVideo: youtube.fetchSearchVideo,
	searchVideoComments: youtube.searchVideoComments
}));

import { CommentSearchError } from '$lib/server/commentSearch';
import { memberships, organizations, users } from '$lib/server/db/schema';
import { COMMENT_SEARCH_LIMIT } from '$lib/tools/commentSearchLimits';
import type { SearchVideo } from '$lib/tools/commentSearchTypes';
import { loadCommentPage, loadVideo, unsearchable, videoAllowance, type FinderRequester } from './commentSearchService';

setupTestDb(['memberships', 'organizations', 'public_tool_rate_limits', 'public_tool_video_uses', 'stripe_subscription_periods', 'users']);

const visitor = (clientAddress: string): FinderRequester => ({ clientAddress, userId: null });
const VISITOR = visitor('203.0.113.7');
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
		expect(await loadVideo(VISITOR, VIDEO.id)).toEqual({ ok: true, value: VIDEO });
		const [id, key, deadline] = youtube.fetchSearchVideo.mock.calls[0];
		expect([id, key]).toEqual([VIDEO.id, 'test-key']);
		expect(deadline).toBeGreaterThanOrEqual(before + 15_000);
		expect(deadline).toBeLessThanOrEqual(Date.now() + 15_000);
	});

	test('every request counts toward one limit per visitor; past it YouTube is not called', async () => {
		for (let i = 0; i < COMMENT_SEARCH_LIMIT.requests; i++) {
			const outcome = i % 2 ? await loadVideo(VISITOR, VIDEO.id) : await loadCommentPage(VISITOR, { videoId: VIDEO.id, query: 'q', pageToken: null });
			expect(outcome.ok).toBe(true);
		}
		youtube.fetchSearchVideo.mockClear();
		const refused = await loadVideo(VISITOR, VIDEO.id);
		expect(refused).toMatchObject({ ok: false, failure: { kind: 'rate_limited' } });
		expect(refused.ok === false && refused.failure.retryAfterSeconds).toBeGreaterThan(0);
		expect(youtube.fetchSearchVideo).not.toHaveBeenCalled();
		expect((await loadVideo(visitor('198.51.100.2'), VIDEO.id)).ok).toBe(true);
	});

	test('a missing API key fails before anything is counted or fetched', async () => {
		env.YOUTUBE_API_KEY = undefined;
		expect(await loadVideo(VISITOR, VIDEO.id)).toEqual({ ok: false, failure: { kind: 'not_configured' } });
		expect(youtube.fetchSearchVideo).not.toHaveBeenCalled();
	});

	test('a search failure comes back as its kind', async () => {
		youtube.searchVideoComments.mockRejectedValue(new CommentSearchError('quota_exhausted', 'quota'));
		expect(await loadCommentPage(VISITOR, { videoId: VIDEO.id, query: 'q', pageToken: null })).toEqual({ ok: false, failure: { kind: 'quota_exhausted' } });
	});

	test('an unexpected error is logged and shown as a generic failure', async () => {
		youtube.fetchSearchVideo.mockRejectedValue(new TypeError('boom'));
		expect(await loadVideo(VISITOR, VIDEO.id)).toEqual({ ok: false, failure: { kind: 'failed' } });
		expect(console.error).toHaveBeenCalledWith('[comment-search] request failed unexpectedly:', expect.any(TypeError));
	});
});

describe('daily video allowance', () => {
	const OTHER = ['aaaaaaaaaa1', 'aaaaaaaaaa2', 'aaaaaaaaaa3', 'aaaaaaaaaa4'];

	test('a 4th video is refused without calling YouTube; searches on the first 3 still run', async () => {
		for (const id of OTHER.slice(0, 3)) expect((await loadVideo(VISITOR, id)).ok).toBe(true);
		youtube.fetchSearchVideo.mockClear();
		expect(await loadVideo(VISITOR, OTHER[3])).toEqual({ ok: false, failure: { kind: 'video_limit' } });
		expect(await loadCommentPage(VISITOR, { videoId: OTHER[3], query: 'q', pageToken: 'P2' })).toEqual({ ok: false, failure: { kind: 'video_limit' } });
		expect(youtube.fetchSearchVideo).not.toHaveBeenCalled();
		expect(youtube.searchVideoComments).not.toHaveBeenCalled();
		expect((await loadCommentPage(VISITOR, { videoId: OTHER[1], query: 'q', pageToken: null })).ok).toBe(true);
		expect(await videoAllowance(VISITOR)).toEqual({ ok: true, value: { used: 3, limit: 3, tier: 'visitor' } });
	});

	test('a video YouTube does not know gives its slot back', async () => {
		youtube.fetchSearchVideo.mockRejectedValue(new CommentSearchError('video_unavailable', 'gone'));
		expect(await loadVideo(VISITOR, OTHER[0])).toEqual({ ok: false, failure: { kind: 'video_unavailable' } });
		expect(await videoAllowance(VISITOR)).toEqual({ ok: true, value: { used: 0, limit: 3, tier: 'visitor' } });
	});

	test('a comment page for a video YouTube does not know gives its slot back', async () => {
		youtube.searchVideoComments.mockRejectedValue(new CommentSearchError('video_unavailable', 'gone'));
		expect(await loadCommentPage(VISITOR, { videoId: OTHER[0], query: 'q', pageToken: 'P2' })).toEqual({ ok: false, failure: { kind: 'video_unavailable' } });
		expect(await videoAllowance(VISITOR)).toEqual({ ok: true, value: { used: 0, limit: 3, tier: 'visitor' } });
	});

	test('a comment page that fails for another reason keeps its slot', async () => {
		youtube.searchVideoComments.mockRejectedValue(new CommentSearchError('youtube_refused', 'nope'));
		expect(await loadCommentPage(VISITOR, { videoId: OTHER[0], query: 'q', pageToken: 'P2' })).toEqual({ ok: false, failure: { kind: 'youtube_refused' } });
		expect(await videoAllowance(VISITOR)).toEqual({ ok: true, value: { used: 1, limit: 3, tier: 'visitor' } });
	});

	test.each([
		['a malformed video ID', { videoId: 'too-short', query: 'q', pageToken: 'P2' }, 'invalid_link'],
		['empty search text', { videoId: OTHER[0], query: '   ', pageToken: 'P2' }, 'invalid_query'],
		['a malformed page token', { videoId: OTHER[0], query: 'q', pageToken: 'bad token!' }, 'invalid_query']
	] as const)('a comment request with %s is refused before it takes a slot', async (_label, request, kind) => {
		expect(await loadCommentPage(VISITOR, request)).toEqual({ ok: false, failure: { kind } });
		expect(youtube.searchVideoComments).not.toHaveBeenCalled();
		expect(await videoAllowance(VISITOR)).toEqual({ ok: true, value: { used: 0, limit: 3, tier: 'visitor' } });
	});

	test('a malformed video link is refused before it takes a slot', async () => {
		expect(await loadVideo(VISITOR, 'too-short')).toEqual({ ok: false, failure: { kind: 'invalid_link' } });
		expect(youtube.fetchSearchVideo).not.toHaveBeenCalled();
		expect(await videoAllowance(VISITOR)).toEqual({ ok: true, value: { used: 0, limit: 3, tier: 'visitor' } });
	});

	const ACCOUNT: FinderRequester = { clientAddress: '203.0.113.7', userId: 'user-1' };

	async function seedAccount(credits: number | null): Promise<void> {
		await testDb().db.insert(users).values({ id: 'user-1', googleSub: 'sub-user-1', email: 'user-1@example.test', displayName: 'User 1' });
		await testDb().db.insert(organizations).values({ id: 'org-1', name: 'Team', plan: 'free', creditsRemaining: credits });
		await testDb().db.insert(memberships).values({ userId: 'user-1', orgId: 'org-1', role: 'owner' });
	}

	test('a free account gets 3 more videos a day on its own count; a 4th is refused', async () => {
		await seedAccount(null);
		const [first, second, third, fourth] = OTHER;
		const allowedToday = [first, second, third];
		for (const id of allowedToday) expect((await loadVideo(VISITOR, id)).ok).toBe(true);
		for (const id of allowedToday) expect((await loadVideo(ACCOUNT, id)).ok).toBe(true);
		expect(await loadVideo(ACCOUNT, fourth)).toEqual({ ok: false, failure: { kind: 'video_limit' } });
		expect(await videoAllowance(ACCOUNT)).toEqual({ ok: true, value: { used: 3, limit: 3, tier: 'free' } });
	});

	test('a paid account gets 25 videos a day', async () => {
		await seedAccount(10);
		for (const id of OTHER) expect((await loadVideo(ACCOUNT, id)).ok).toBe(true);
		expect(await videoAllowance(ACCOUNT)).toEqual({ ok: true, value: { used: 4, limit: 25, tier: 'paid' } });
		expect(await videoAllowance(VISITOR)).toEqual({ ok: true, value: { used: 0, limit: 3, tier: 'visitor' } });
	});

	test('a billing read that fails is a logged failure, not a guessed allowance', async () => {
		await testDb().db.insert(users).values({ id: 'user-1', googleSub: 'sub-user-1', email: 'user-1@example.test', displayName: 'User 1' });
		env.MODERATY_DEPLOYMENT = '';
		try {
			expect(await loadVideo(ACCOUNT, OTHER[0])).toEqual({ ok: false, failure: { kind: 'failed' } });
			expect(await videoAllowance(ACCOUNT)).toEqual({ ok: false, failure: { kind: 'failed' } });
			expect(console.error).toHaveBeenCalled();
			expect(youtube.fetchSearchVideo).not.toHaveBeenCalled();
		} finally {
			env.MODERATY_DEPLOYMENT = 'official-hosted';
		}
	});
});

describe('unsearchable', () => {
	test('comments off, then no comments, else searchable', () => {
		expect(unsearchable({ ...VIDEO, commentsDisabled: true, commentCount: null })).toEqual({ kind: 'comments_disabled' });
		expect(unsearchable({ ...VIDEO, commentCount: 0 })).toEqual({ kind: 'no_comments' });
		expect(unsearchable(VIDEO)).toBeNull();
	});
});
