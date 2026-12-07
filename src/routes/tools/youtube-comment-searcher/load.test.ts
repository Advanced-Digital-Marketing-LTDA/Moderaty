import { isRedirect } from '@sveltejs/kit';
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'https://preview.example' } }));
const service = vi.hoisted(() => ({ loadVideo: vi.fn(), loadCommentPage: vi.fn() }));
vi.mock('$lib/server/commentSearchService', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/commentSearchService')>()),
	loadVideo: service.loadVideo,
	loadCommentPage: service.loadCommentPage
}));

import type { SearchVideo } from '$lib/tools/commentSearchTypes';
import { load } from './+page.server';

const ID = 'jNQXAC9IVRw';
const VIDEO: SearchVideo = { id: ID, title: 'Me at the zoo', channelTitle: 'jawed', thumbnailUrl: null, viewCount: 9, commentCount: 3, commentsDisabled: false };
const COMMENT = { id: 'c1', isReply: false, author: '@a', avatarUrl: null, publishedAt: '2026-12-06T10:00:00Z', text: 'zoo', likeCount: 1, replyCount: 0, url: 'u' };

function run(search: string) {
	const setHeaders = vi.fn<(headers: Record<string, string>) => void>();
	const event = { url: new URL(`https://preview.example/tools/youtube-comment-searcher/${search}`), getClientAddress: () => '203.0.113.7', setHeaders };
	return { result: load(event as never) as Promise<Record<string, unknown>>, setHeaders };
}

beforeEach(() => {
	service.loadVideo.mockReset().mockResolvedValue({ ok: true, value: VIDEO });
	service.loadCommentPage.mockReset().mockResolvedValue({ ok: true, value: { comments: [COMMENT], nextPageToken: 'P2', skipped: 0 } });
});

describe('the comment searcher load', () => {
	test('the bare page loads nothing from YouTube and stays indexable', async () => {
		const { result, setHeaders } = run('');
		expect(await result).toEqual({ siteOrigin: 'https://preview.example', search: null });
		expect(setHeaders).not.toHaveBeenCalled();
		expect(service.loadVideo).not.toHaveBeenCalled();
	});

	test('text that is not a link fails at once, without calling YouTube, and is shown back', async () => {
		const { result, setHeaders } = run('?v=hello+world');
		expect((await result).search).toEqual({ input: 'hello world', video: null, query: null, results: null, failure: { kind: 'invalid_link' } });
		expect(setHeaders).toHaveBeenCalledWith({ 'X-Robots-Tag': 'noindex' });
		expect(service.loadVideo).not.toHaveBeenCalled();
	});

	test('a full link redirects to the short ?v= address, keeping the search', async () => {
		const { result } = run(`?v=${encodeURIComponent(`https://youtu.be/${ID}`)}&q=zoo`);
		const thrown = await result.then(() => null, (error: unknown) => error);
		expect(isRedirect(thrown)).toBe(true);
		expect(thrown).toMatchObject({ status: 303, location: `/tools/youtube-comment-searcher/?v=${ID}&q=zoo` });
	});

	test('?v= alone loads the video for this visitor and marks the page noindex', async () => {
		const { result, setHeaders } = run(`?v=${ID}`);
		expect((await result).search).toEqual({ input: ID, video: VIDEO, query: null, results: null, failure: null });
		expect(service.loadVideo).toHaveBeenCalledWith('203.0.113.7', ID);
		expect(service.loadCommentPage).not.toHaveBeenCalled();
		expect(setHeaders).toHaveBeenCalledWith({ 'X-Robots-Tag': 'noindex' });
	});

	test('&q= runs the first page of the search', async () => {
		const { result } = run(`?v=${ID}&q=%20zoo%20`);
		expect((await result).search).toEqual({ input: ID, video: VIDEO, query: 'zoo', results: { comments: [COMMENT], nextPageToken: 'P2' }, failure: null });
		expect(service.loadCommentPage).toHaveBeenCalledWith('203.0.113.7', { videoId: ID, query: 'zoo', pageToken: null });
	});

	test('a blank q is no search', async () => {
		const { result } = run(`?v=${ID}&q=%20%20`);
		expect((await result).search).toMatchObject({ query: null, results: null });
		expect(service.loadCommentPage).not.toHaveBeenCalled();
	});

	test('a video whose comments are off fails without a search call', async () => {
		service.loadVideo.mockResolvedValue({ ok: true, value: { ...VIDEO, commentCount: null, commentsDisabled: true } });
		const { result } = run(`?v=${ID}&q=zoo`);
		expect((await result).search).toMatchObject({ failure: { kind: 'comments_disabled' }, results: null });
		expect(service.loadCommentPage).not.toHaveBeenCalled();
	});

	test('a failed video load is shown with no video', async () => {
		service.loadVideo.mockResolvedValue({ ok: false, failure: { kind: 'rate_limited', retryAfterSeconds: 90 } });
		const { result } = run(`?v=${ID}&q=zoo`);
		expect((await result).search).toEqual({ input: ID, video: null, query: 'zoo', results: null, failure: { kind: 'rate_limited', retryAfterSeconds: 90 } });
	});

	test('a failed search keeps the video', async () => {
		service.loadCommentPage.mockResolvedValue({ ok: false, failure: { kind: 'youtube_refused' } });
		const { result } = run(`?v=${ID}&q=zoo`);
		expect((await result).search).toMatchObject({ video: VIDEO, results: null, failure: { kind: 'youtube_refused' } });
	});
});
