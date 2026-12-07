// Runs the whole chain: page load, search service, rate limit on a test database and the YouTube client.
// Only the network call to YouTube is faked.
import { isRedirect } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setupTestDb } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ APP_URL: 'https://preview.example', YOUTUBE_API_KEY: 'test-key', ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' }));
vi.mock('$env/dynamic/private', () => ({ env }));
const fetchWithRetry = vi.hoisted(() => vi.fn<(input: URL, init?: RequestInit, deadline?: number) => Promise<Response>>());
vi.mock('$lib/server/http', () => ({ fetchWithRetry }));

import { TEST_VIDEO_ID as ID, threadItem, threadList, videoList, youtubeError } from '$lib/server/testyoutube';
import { load } from './+page.server';

setupTestDb(['memberships', 'organizations', 'public_tool_rate_limits', 'public_tool_video_uses', 'stripe_subscription_periods', 'users']);

const VIDEO = {
	id: ID,
	title: 'Me at the zoo',
	channelTitle: 'jawed',
	thumbnailUrl: 'https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg',
	viewCount: 450409076,
	commentCount: 10642830,
	commentsDisabled: false
};

type Route = (url: URL) => Response;
let videos: Route;
let threads: Route;

function run(search: string, user: { id: string } | null = null) {
	const setHeaders = vi.fn<(headers: Record<string, string>) => void>();
	const event = { url: new URL(`https://preview.example/tools/youtube-comment-searcher/${search}`), getClientAddress: () => '203.0.113.7', setHeaders, locals: { user } };
	return { result: load(event as never) as Promise<Record<string, unknown>>, setHeaders };
}

const calledEndpoints = () => fetchWithRetry.mock.calls.map(([url]) => url.pathname);

beforeEach(() => {
	videos = () => videoList();
	threads = () => threadList([threadItem('c1', 'the zoo is great')], 'P2');
	fetchWithRetry.mockImplementation(async (url) => (url.pathname.endsWith('/videos') ? videos(url) : threads(url)));
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	fetchWithRetry.mockReset();
});

describe('the comment searcher load', () => {
	test('the bare page calls nothing and stays indexable', async () => {
		const { result, setHeaders } = run('');
		expect(await result).toEqual({ siteOrigin: 'https://preview.example', search: null, allowance: { ok: true, allowance: { used: 0, limit: 3, tier: 'visitor' } } });
		expect(setHeaders).not.toHaveBeenCalled();
		expect(fetchWithRetry).not.toHaveBeenCalled();
	});

	test('text that is not a link fails at once, without calling YouTube, and is shown back', async () => {
		const { result, setHeaders } = run('?v=hello+world');
		expect((await result).search).toEqual({ input: 'hello world', video: null, query: null, results: null, failure: { kind: 'invalid_link' } });
		expect(setHeaders).toHaveBeenCalledWith({ 'X-Robots-Tag': 'noindex' });
		expect(fetchWithRetry).not.toHaveBeenCalled();
	});

	test('a full link redirects to the short ?v= address, keeping the search', async () => {
		const { result } = run(`?v=${encodeURIComponent(`https://youtu.be/${ID}`)}&q=zoo`);
		const thrown = await result.then(() => null, (error: unknown) => error);
		expect(isRedirect(thrown)).toBe(true);
		expect(thrown).toMatchObject({ status: 303, location: `/tools/youtube-comment-searcher/?v=${ID}&q=zoo` });
		expect(fetchWithRetry).not.toHaveBeenCalled();
	});

	test('?v= alone loads the parsed video from YouTube and marks the page noindex', async () => {
		const { result, setHeaders } = run(`?v=${ID}`);
		expect((await result).search).toEqual({ input: ID, video: VIDEO, query: null, results: null, failure: null });
		expect(calledEndpoints()).toEqual(['/youtube/v3/videos']);
		expect(fetchWithRetry.mock.calls[0][0].searchParams.get('id')).toBe(ID);
		expect(setHeaders).toHaveBeenCalledWith({ 'X-Robots-Tag': 'noindex' });
	});

	test('&q= runs the first page of the search with the trimmed text', async () => {
		const { result } = run(`?v=${ID}&q=%20zoo%20`);
		const search = (await result).search as { query: string; results: { comments: { id: string; text: string }[]; nextPageToken: string } };
		expect(search.query).toBe('zoo');
		expect(search.results.nextPageToken).toBe('P2');
		expect(search.results.comments.map(({ id, text }) => ({ id, text }))).toEqual([{ id: 'c1', text: 'the zoo is great' }]);
		expect(calledEndpoints()).toEqual(['/youtube/v3/videos', '/youtube/v3/commentThreads']);
		const searchUrl = fetchWithRetry.mock.calls[1][0];
		expect(searchUrl.searchParams.get('searchTerms')).toBe('zoo');
		expect(searchUrl.searchParams.has('pageToken')).toBe(false);
	});

	test('a blank q is no search', async () => {
		const { result } = run(`?v=${ID}&q=%20%20`);
		expect((await result).search).toMatchObject({ query: null, results: null });
		expect(calledEndpoints()).toEqual(['/youtube/v3/videos']);
	});

	test('a video whose comments are off fails without a search call', async () => {
		videos = () => videoList({ statistics: { viewCount: '12' } });
		const { result } = run(`?v=${ID}&q=zoo`);
		expect((await result).search).toMatchObject({ video: { commentsDisabled: true }, failure: { kind: 'comments_disabled' }, results: null });
		expect(calledEndpoints()).toEqual(['/youtube/v3/videos']);
	});

	test('a video YouTube cannot find is shown as unavailable, with no video', async () => {
		videos = () => youtubeError(404, 'videoNotFound');
		const { result } = run(`?v=${ID}&q=zoo`);
		expect((await result).search).toEqual({ input: ID, video: null, query: 'zoo', results: null, failure: { kind: 'video_unavailable' } });
	});

	test('a refused search keeps the video and shows the failure', async () => {
		threads = () => youtubeError(403, 'forbidden');
		const { result } = run(`?v=${ID}&q=zoo`);
		expect((await result).search).toMatchObject({ video: VIDEO, results: null, failure: { kind: 'youtube_refused' } });
	});
});

describe('the daily video allowance', () => {
	const OTHER = ['aaaaaaaaaa1', 'aaaaaaaaaa2', 'aaaaaaaaaa3', 'aaaaaaaaaa4'];
	beforeEach(() => {
		videos = (url) => videoList({ id: url.searchParams.get('id') });
	});

	test('the third video uses up the allowance; a fourth is refused without calling YouTube', async () => {
		for (const id of OTHER.slice(0, 2)) await run(`?v=${id}`).result;
		const third = await run(`?v=${OTHER[2]}`).result;
		expect(third.search).toMatchObject({ failure: null, video: { id: OTHER[2] } });
		expect(third.allowance).toEqual({ ok: true, allowance: { used: 3, limit: 3, tier: 'visitor' } });
		fetchWithRetry.mockClear();
		const fourth = await run(`?v=${OTHER[3]}`).result;
		expect(fourth.search).toMatchObject({ video: null, failure: { kind: 'video_limit' } });
		expect(fetchWithRetry).not.toHaveBeenCalled();
		expect((await run('').result).allowance).toEqual({ ok: true, allowance: { used: 3, limit: 3, tier: 'visitor' } });
	});

	test('a search on a video already loaded today still runs at the limit', async () => {
		for (const id of OTHER.slice(0, 3)) await run(`?v=${id}`).result;
		const again = await run(`?v=${OTHER[1]}&q=zoo`).result;
		expect(again.search).toMatchObject({ failure: null, results: { nextPageToken: 'P2' } });
	});

	test('signing up after the visitor limit loads the next video on a free account allowance of 3', async () => {
		for (const id of OTHER.slice(0, 3)) await run(`?v=${id}`).result;
		const signedIn = await run(`?v=${OTHER[3]}`, { id: 'user-1' }).result;
		expect(signedIn.search).toMatchObject({ failure: null, video: { id: OTHER[3] } });
		expect(signedIn.allowance).toEqual({ ok: true, allowance: { used: 1, limit: 3, tier: 'free' } });
	});
});
