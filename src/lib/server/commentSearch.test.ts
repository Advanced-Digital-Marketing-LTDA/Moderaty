import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: 'test-key' as string | undefined }));
vi.mock('$env/dynamic/private', () => ({ env }));
const fetchWithRetry = vi.hoisted(() => vi.fn<(input: URL, init?: RequestInit, deadline?: number) => Promise<Response>>());
vi.mock('$lib/server/http', () => ({ fetchWithRetry }));

import { CommentSearchError, fetchSearchVideo, searchVideoComments, youtubeApiKey } from './commentSearch';

const VIDEO = 'jNQXAC9IVRw';
const DEADLINE = Date.now() + 60_000;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function youtubeError(status: number, reason: string): Response {
	return json({ error: { code: status, message: 'refused', errors: [{ reason }] } }, status);
}

function requestedUrl(call = 0): URL {
	return fetchWithRetry.mock.calls[call][0];
}

async function failureKind(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof CommentSearchError) return error.kind;
		throw error;
	}
	throw new Error('expected a CommentSearchError');
}

const videoItem = (overrides: Record<string, unknown> = {}) => ({
	id: VIDEO,
	snippet: {
		title: 'Me at the zoo',
		channelTitle: 'jawed',
		thumbnails: { medium: { url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg' } }
	},
	statistics: { viewCount: '450409076', commentCount: '10642830' },
	...overrides
});

function comment(id: string, text: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		snippet: {
			textDisplay: text,
			authorDisplayName: `@author-${id}`,
			authorProfileImageUrl: `https://yt3.ggpht.com/${id}=s48`,
			publishedAt: '2026-12-06T10:00:00Z',
			likeCount: 3,
			...extra
		}
	};
}

function thread(id: string, text: string, replies: unknown[] = [], totalReplyCount = replies.length) {
	return { id, snippet: { topLevelComment: comment(id, text), totalReplyCount }, replies: { comments: replies } };
}

beforeEach(() => {
	env.YOUTUBE_API_KEY = 'test-key';
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
	fetchWithRetry.mockReset();
});

describe('youtubeApiKey', () => {
	test('returns the configured key', () => {
		expect(youtubeApiKey()).toBe('test-key');
	});

	test.each([[undefined], [''], ['   ']])('fails loudly when the key is %j', async (value) => {
		env.YOUTUBE_API_KEY = value;
		expect(await failureKind(Promise.resolve().then(youtubeApiKey))).toBe('not_configured');
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining('YOUTUBE_API_KEY is not configured'));
	});
});

describe('fetchSearchVideo', () => {
	test('asks videos.list for the snippet and statistics with the API key, and reads the card fields', async () => {
		fetchWithRetry.mockResolvedValue(json({ items: [videoItem()] }));
		const video = await fetchSearchVideo(VIDEO, 'test-key', DEADLINE);
		const url = requestedUrl();
		expect(url.origin + url.pathname).toBe('https://www.googleapis.com/youtube/v3/videos');
		expect(Object.fromEntries(url.searchParams)).toEqual({ part: 'snippet,statistics', id: VIDEO, key: 'test-key' });
		expect(fetchWithRetry.mock.calls[0][2]).toBe(DEADLINE);
		expect(video).toEqual({
			id: VIDEO,
			title: 'Me at the zoo',
			channelTitle: 'jawed',
			thumbnailUrl: 'https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg',
			viewCount: 450409076,
			commentCount: 10642830,
			commentsDisabled: false
		});
	});

	test('an empty result means the video is deleted or private', async () => {
		fetchWithRetry.mockResolvedValue(json({ items: [] }));
		expect(await failureKind(fetchSearchVideo(VIDEO, 'k', DEADLINE))).toBe('video_unavailable');
	});

	test('a video with no comment count has its comments turned off', async () => {
		fetchWithRetry.mockResolvedValue(json({ items: [videoItem({ statistics: { viewCount: '12' } })] }));
		expect(await fetchSearchVideo(VIDEO, 'k', DEADLINE)).toMatchObject({ commentCount: null, commentsDisabled: true, viewCount: 12 });
	});

	test('a zero comment count is kept as zero, not as comments off', async () => {
		fetchWithRetry.mockResolvedValue(json({ items: [videoItem({ statistics: { viewCount: '12', commentCount: '0' } })] }));
		expect(await fetchSearchVideo(VIDEO, 'k', DEADLINE)).toMatchObject({ commentCount: 0, commentsDisabled: false });
	});

	test.each([
		['a non-numeric view count', videoItem({ statistics: { viewCount: 'lots', commentCount: '1' } })],
		['a negative comment count', videoItem({ statistics: { viewCount: '1', commentCount: '-1' } })],
		['a missing title', videoItem({ snippet: { channelTitle: 'x' } })],
		['a title that is not a string', videoItem({ snippet: { title: 42 } })],
		['another video', videoItem({ id: 'aaaaaaaaaaa' })]
	])('a video with %s fails the call instead of passing it through', async (_label, item) => {
		fetchWithRetry.mockResolvedValue(json({ items: [item] }));
		expect(await failureKind(fetchSearchVideo(VIDEO, 'k', DEADLINE))).toBe('failed');
	});

	test('only thumbnails from YouTube’s image host are used, in medium, high, default order', async () => {
		fetchWithRetry.mockResolvedValue(
			json({
				items: [
					videoItem({
						snippet: {
							title: 't',
							thumbnails: { medium: { url: 'https://evil.example/x.jpg' }, high: { url: 'https://i.ytimg.com/vi/x/hq.jpg' }, default: { url: 'https://i.ytimg.com/vi/x/d.jpg' } }
						}
					})
				]
			})
		);
		expect((await fetchSearchVideo(VIDEO, 'k', DEADLINE)).thumbnailUrl).toBe('https://i.ytimg.com/vi/x/hq.jpg');
		fetchWithRetry.mockResolvedValue(json({ items: [videoItem({ snippet: { title: 't', thumbnails: { medium: { url: 'http://i.ytimg.com/x.jpg' } } } })] }));
		expect((await fetchSearchVideo(VIDEO, 'k', DEADLINE)).thumbnailUrl).toBeNull();
	});

	test('rejects a malformed video ID before calling YouTube', async () => {
		expect(await failureKind(fetchSearchVideo('nope', 'k', DEADLINE))).toBe('invalid_link');
		expect(fetchWithRetry).not.toHaveBeenCalled();
	});
});

describe('refusals and failures', () => {
	test.each([
		[youtubeError(403, 'quotaExceeded'), 'quota_exhausted'],
		[youtubeError(403, 'dailyLimitExceeded'), 'quota_exhausted'],
		[youtubeError(403, 'commentsDisabled'), 'comments_disabled'],
		[youtubeError(404, 'videoNotFound'), 'video_unavailable'],
		[new Response('gone', { status: 404 }), 'video_unavailable'],
		[youtubeError(403, 'forbidden'), 'youtube_refused'],
		[youtubeError(400, 'processingFailure'), 'youtube_refused'],
		[new Response('oops', { status: 503 }), 'failed'],
		[new Response('not json', { status: 200 }), 'failed'],
		[json({ kind: 'youtube#commentThreadListResponse' }), 'failed']
	])('maps a %s response to %s and logs it', async (response, kind) => {
		fetchWithRetry.mockResolvedValue(response);
		expect(await failureKind(searchVideoComments({ videoId: VIDEO, query: 'zoo', pageToken: null }, 'k', DEADLINE))).toBe(kind);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`video ${VIDEO}`));
	});

	test('a request that never completes is a failure, logged without the key', async () => {
		fetchWithRetry.mockRejectedValue(new Error('socket hang up'));
		expect(await failureKind(fetchSearchVideo(VIDEO, 'secret-key', DEADLINE))).toBe('failed');
		const logged = JSON.stringify((console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls);
		expect(logged).not.toContain('secret-key');
	});
});

describe('searchVideoComments', () => {
	test('uses YouTube’s own search: searchTerms, newest first, plain text, 20 a page', async () => {
		fetchWithRetry.mockResolvedValue(json({ items: [] }));
		await searchVideoComments({ videoId: VIDEO, query: '  elephants  ', pageToken: 'NEXT_token-1=' }, 'test-key', DEADLINE);
		const url = requestedUrl();
		expect(url.origin + url.pathname).toBe('https://www.googleapis.com/youtube/v3/commentThreads');
		expect(Object.fromEntries(url.searchParams)).toEqual({
			part: 'snippet,replies',
			videoId: VIDEO,
			searchTerms: 'elephants',
			order: 'time',
			textFormat: 'plainText',
			maxResults: '20',
			pageToken: 'NEXT_token-1=',
			key: 'test-key'
		});
	});

	test('returns a card per thread with its counts and a link to the comment, and the next page token', async () => {
		fetchWithRetry.mockResolvedValue(json({ items: [thread('c1', 'Here we are in front of the elephants', [], 4)], nextPageToken: 'P2' }));
		const page = await searchVideoComments({ videoId: VIDEO, query: 'elephants', pageToken: null }, 'k', DEADLINE);
		expect(page).toEqual({
			comments: [
				{
					id: 'c1',
					isReply: false,
					author: '@author-c1',
					avatarUrl: 'https://yt3.ggpht.com/c1=s48',
					publishedAt: '2026-12-06T10:00:00Z',
					text: 'Here we are in front of the elephants',
					likeCount: 3,
					replyCount: 4,
					url: `https://www.youtube.com/watch?v=${VIDEO}&lc=c1`
				}
			],
			nextPageToken: 'P2',
			skipped: 0
		});
	});

	test('included replies that contain the search text follow their thread as reply cards; others are left out', async () => {
		const replies = [comment('c1.r1', 'ELEPHANTS rule'), comment('c1.r2', 'nice video')];
		fetchWithRetry.mockResolvedValue(json({ items: [thread('c1', 'the elephants', replies)] }));
		const page = await searchVideoComments({ videoId: VIDEO, query: 'Elephants', pageToken: null }, 'k', DEADLINE);
		expect(page.comments.map((c) => [c.id, c.isReply, c.replyCount])).toEqual([
			['c1', false, 2],
			['c1.r1', true, null]
		]);
	});

	test('a malformed item is skipped and counted, never fatal (I1)', async () => {
		const badDate = { id: 'bad-date', snippet: { topLevelComment: comment('bad-date', 'zoo', { publishedAt: 'yesterday' }) } };
		const negativeReplies = { id: 'neg', snippet: { topLevelComment: comment('neg', 'zoo'), totalReplyCount: -2 } };
		fetchWithRetry.mockResolvedValue(json({ items: [null, { id: 'x', snippet: {} }, badDate, thread('ok', 'zoo'), negativeReplies] }));
		const page = await searchVideoComments({ videoId: VIDEO, query: 'zoo', pageToken: null }, 'k', DEADLINE);
		expect(page.comments.map((c) => c.id)).toEqual(['ok']);
		expect(page.skipped).toBe(4);
		expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('skipped 4 malformed item(s)'));
	});

	test('missing counts stay unknown instead of showing zero', async () => {
		const item = { id: 'c1', snippet: { topLevelComment: comment('c1', 'zoo', { likeCount: undefined }) } };
		fetchWithRetry.mockResolvedValue(json({ items: [item] }));
		const [card] = (await searchVideoComments({ videoId: VIDEO, query: 'zoo', pageToken: null }, 'k', DEADLINE)).comments;
		expect(card).toMatchObject({ likeCount: null, replyCount: null });
	});

	test('avatars from other hosts are not rendered', async () => {
		const item = { id: 'c1', snippet: { topLevelComment: comment('c1', 'zoo', { authorProfileImageUrl: 'https://tracker.example/a.png' }), totalReplyCount: 0 } };
		fetchWithRetry.mockResolvedValue(json({ items: [item] }));
		const [card] = (await searchVideoComments({ videoId: VIDEO, query: 'zoo', pageToken: null }, 'k', DEADLINE)).comments;
		expect(card.avatarUrl).toBeNull();
	});

	test('a malformed next page token fails the call', async () => {
		fetchWithRetry.mockResolvedValue(json({ items: [], nextPageToken: 'bad token<script>' }));
		expect(await failureKind(searchVideoComments({ videoId: VIDEO, query: 'zoo', pageToken: null }, 'k', DEADLINE))).toBe('failed');
	});

	test.each([
		[{ videoId: 'short', query: 'zoo', pageToken: null }, 'invalid_link'],
		[{ videoId: VIDEO, query: '   ', pageToken: null }, 'invalid_query'],
		[{ videoId: VIDEO, query: 'x'.repeat(201), pageToken: null }, 'invalid_query'],
		[{ videoId: VIDEO, query: 'zoo', pageToken: 'has space' }, 'invalid_query']
	])('rejects %j before calling YouTube', async (request, kind) => {
		expect(await failureKind(searchVideoComments(request, 'k', DEADLINE))).toBe(kind);
		expect(fetchWithRetry).not.toHaveBeenCalled();
	});
});
