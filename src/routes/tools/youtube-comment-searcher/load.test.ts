// Runs the whole chain: page load, search service, rate limit on a test database and the YouTube client.
// Only the network call to YouTube is faked.
import { isRedirect } from '@sveltejs/kit';
import * as fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setupTestDb, wipeTables } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ APP_URL: 'https://preview.example', YOUTUBE_API_KEY: 'test-key', ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' }));
vi.mock('$env/dynamic/private', () => ({ env }));
const fetchWithRetry = vi.hoisted(() => vi.fn<(input: URL, init?: RequestInit, deadline?: number) => Promise<Response>>());
vi.mock('$lib/server/http', () => ({ fetchWithRetry }));

import { threadItem, threadList, videoList, youtubeError } from '$lib/server/testyoutube';
import { COMMENT_SEARCH_VIDEO_ALLOWANCE } from '$lib/tools/commentSearchLimits';
import { parseYoutubeVideoId } from '$lib/tools/youtubeVideoId';
import { load } from './+page.server';

const TABLES = ['memberships', 'organizations', 'public_tool_rate_limits', 'public_tool_video_uses', 'stripe_subscription_periods', 'users'];
setupTestDb(TABLES);

type Loaded = {
	siteOrigin: string;
	search: { input: string; query: string | null; video: { id: string; commentsDisabled: boolean } | null; results: { comments: { id: string; text: string }[]; nextPageToken: string | null } | null; failure: { kind: string } | null } | null;
	allowance: { ok: boolean; allowance: { used: number; limit: number; tier: string } };
};

type Route = (url: URL) => Response;
let videos: Route;
let threads: Route;

function run(params: Record<string, string>, user: { id: string } | null = null, address = '203.0.113.7') {
	const setHeaders = vi.fn<(headers: Record<string, string>) => void>();
	const url = new URL('https://preview.example/tools/youtube-comment-searcher/');
	for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
	const event = { url, getClientAddress: () => address, setHeaders, locals: { user } };
	return { result: load(event as never) as Promise<Loaded>, setHeaders };
}

const calls = () => fetchWithRetry.mock.calls.map(([url]) => url);
const healthyVideos: Route = (url) => videoList({ id: url.searchParams.get('id') });
const healthyThreads: Route = () => threadList([threadItem('c1', 'the zoo is great')], 'P2');
async function fresh() {
	await wipeTables(TABLES);
	fetchWithRetry.mockClear();
	videos = healthyVideos;
	threads = healthyThreads;
}

beforeEach(() => {
	fetchWithRetry.mockImplementation(async (url) => (url.pathname.endsWith('/videos') ? videos(url) : threads(url)));
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	fetchWithRetry.mockReset();
});

const videoId = fc.stringMatching(/^[A-Za-z0-9_-]{11}$/);
const query = fc.stringMatching(/^[ ]{0,2}[a-z0-9&=#? ]{0,12}[ ]{0,2}$/);

test('only an address naming a video is kept out of search engines, and only a video link reaches YouTube', async () => {
	const notALink = fc.string({ maxLength: 40 }).filter((text) => parseYoutubeVideoId(text) === null);
	await fc.assert(
		fc.asyncProperty(fc.option(notALink), query, async (input, q) => {
			await fresh();
			const { result, setHeaders } = run(input === null ? { q } : { v: input, q });
			const { siteOrigin, search, allowance } = await result;
			expect(siteOrigin).toBe(env.APP_URL);
			// Nothing was loaded, so nothing was spent.
			expect(allowance).toEqual({ ok: true, allowance: { used: 0, limit: COMMENT_SEARCH_VIDEO_ALLOWANCE.visitor, tier: 'visitor' } });
			expect(search).toEqual(input === null ? null : { input, video: null, query: q.trim() || null, results: null, failure: { kind: 'invalid_link' } });
			expect(setHeaders.mock.calls).toEqual(input === null ? [] : [[{ 'X-Robots-Tag': 'noindex' }]]);
			expect(calls()).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('any other way of writing a video redirects to the short address, keeping the search', async () => {
	const written = fc.constantFrom(
		(id: string) => `https://youtu.be/${id}`,
		(id: string) => `https://www.youtube.com/watch?v=${id}&t=4`,
		(id: string) => `youtube.com/shorts/${id}`,
		(id: string) => `  ${id} `
	);
	await fc.assert(
		fc.asyncProperty(videoId, written, query, async (id, write, q) => {
			await fresh();
			const thrown = await run({ v: write(id), q }).result.then(() => null, (error: unknown) => error);
			expect(isRedirect(thrown)).toBe(true);
			const { status, location } = thrown as { status: number; location: string };
			expect(status).toBe(308);
			const target = new URL(location, env.APP_URL);
			expect(target.pathname).toBe('/tools/youtube-comment-searcher/');
			expect(Object.fromEntries(target.searchParams)).toEqual(q.trim() ? { v: id, q: q.trim() } : { v: id });
			expect(calls()).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('the address loads that video, and a non-blank q runs the first page of the search for it', async () => {
	const comments = fc.uniqueArray(fc.record({ id: fc.stringMatching(/^[a-z0-9]{1,8}$/), text: fc.stringMatching(/^[a-z ]{1,20}$/) }), { selector: (one) => one.id, maxLength: 4 });
	await fc.assert(
		fc.asyncProperty(videoId, query, comments, fc.option(fc.stringMatching(/^[A-Za-z0-9]{1,10}$/)), async (id, q, found, next) => {
			await fresh();
			threads = () => threadList(found.map((one) => threadItem(one.id, one.text)), next ?? undefined);
			const { search } = await run({ v: id, q }).result;
			const wanted = q.trim();
			expect(search).toMatchObject({ input: id, video: { id }, query: wanted || null, failure: null });
			const [videoCall, searchCall, ...more] = calls();
			expect(videoCall.searchParams.get('id')).toBe(id);
			expect(more).toEqual([]);
			if (!wanted) {
				expect(search!.results).toBeNull();
				expect(searchCall).toBeUndefined();
			} else {
				expect(search!.results!.comments.map(({ id, text }) => ({ id, text }))).toEqual(found);
				expect(search!.results!.nextPageToken).toBe(next);
				expect(videoCall.pathname).toMatch(/\/videos$/);
				expect(searchCall.pathname).toMatch(/\/commentThreads$/);
				expect(searchCall.searchParams.get('videoId')).toBe(id);
				expect(searchCall.searchParams.get('searchTerms')).toBe(wanted);
				expect(searchCall.searchParams.has('pageToken')).toBe(false);
			}
		}),
		{ numRuns: 100 }
	);
});

test('each YouTube failure is shown, keeping the video when it was found', async () => {
	const failures = fc.constantFrom(
		{ name: 'comments off', videos: (url: URL) => videoList({ id: url.searchParams.get('id'), statistics: { viewCount: '12' } }), kind: 'comments_disabled', found: true, calls: 1 },
		{ name: 'unknown video', videos: () => youtubeError(404, 'videoNotFound'), kind: 'video_unavailable', found: false, calls: 1 },
		{ name: 'refused search', threads: () => youtubeError(403, 'forbidden'), kind: 'youtube_refused', found: true, calls: 2 }
	);
	await fc.assert(
		fc.asyncProperty(videoId, failures, async (id, failure) => {
			await fresh();
			videos = failure.videos ?? healthyVideos;
			threads = failure.threads ?? healthyThreads;
			const { search } = await run({ v: id, q: 'zoo' }).result;
			expect(search).toMatchObject({ query: 'zoo', results: null, failure: { kind: failure.kind } });
			expect(search!.video?.id ?? null).toBe(failure.found ? id : null);
			expect(calls()).toHaveLength(failure.calls);
		}),
		{ numRuns: 100 }
	);
});

test('each visitor or account loads up to its allowance of different videos a day, and reloads them freely', async () => {
	const pool = ['aaaaaaaaaa1', 'aaaaaaaaaa2', 'aaaaaaaaaa3', 'aaaaaaaaaa4', 'aaaaaaaaaa5'];
	const visit = fc.record({
		id: fc.constantFrom(...pool),
		who: fc.constantFrom({ address: '203.0.113.7', user: null }, { address: '203.0.113.8', user: null }, { address: '203.0.113.7', user: { id: 'user-1' } }),
		q: fc.constantFrom('', 'zoo')
	});
	await fc.assert(
		fc.asyncProperty(fc.array(visit, { minLength: 4, maxLength: 12 }), async (visits) => {
			await fresh();
			const loaded = new Map<string, Set<string>>();
			for (const { id, who, q } of visits) {
				const key = who.user?.id ?? who.address;
				const tier = who.user ? 'free' : 'visitor';
				const limit = COMMENT_SEARCH_VIDEO_ALLOWANCE[tier];
				const seen = loaded.get(key) ?? new Set<string>();
				loaded.set(key, seen);
				const allowed = seen.has(id) || seen.size < limit;
				if (allowed) seen.add(id);
				fetchWithRetry.mockClear();
				const { search, allowance } = await run({ v: id, q }, who.user, who.address).result;
				expect(search!.failure?.kind ?? null).toBe(allowed ? null : 'video_limit');
				expect(search!.video?.id ?? null).toBe(allowed ? id : null);
				expect(calls().length > 0).toBe(allowed);
				expect(Boolean(search!.results)).toBe(allowed && q !== '');
				expect(allowance).toEqual({ ok: true, allowance: { used: seen.size, limit, tier } });
			}
		}),
		{ numRuns: 100 }
	);
});
