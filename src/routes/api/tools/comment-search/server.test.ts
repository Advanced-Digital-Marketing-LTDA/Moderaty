// Runs the whole chain: endpoint, search service, rate limit on a test database and the YouTube client.
// Only the network call to YouTube is faked.
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import { setupTestDb, wipeTables } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: undefined as string | undefined, ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' }));
vi.mock('$env/dynamic/private', () => ({ env }));
const fetchWithRetry = vi.hoisted(() => vi.fn<(input: URL, init?: RequestInit, deadline?: number) => Promise<Response>>());
vi.mock('$lib/server/http', () => ({ fetchWithRetry }));

import { COMMENT_SEARCH_LIMIT, COMMENT_SEARCH_VIDEO_ALLOWANCE } from '$lib/tools/commentSearchLimits';
import { threadItem, threadList, youtubeError } from '$lib/server/testyoutube';
import { GET } from './+server';
import '$lib/server/testarbitraries';

const TABLES = ['memberships', 'organizations', 'public_tool_rate_limits', 'public_tool_video_uses', 'stripe_subscription_periods', 'users'];
setupTestDb(TABLES);

interface Ask { v?: string; q?: string; pageToken?: string; ip?: string; user?: { id: string } | null }
function get({ ip = '203.0.113.7', user = null, ...params }: Ask) {
	const url = new URL('https://preview.example/api/tools/comment-search');
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return GET({ url, getClientAddress: () => ip, locals: { user } } as Parameters<typeof GET>[0]);
}

const videoArb = fc.stringMatching(/^[A-Za-z0-9_-]{11}$/);
const askArb = fc.record({ v: videoArb, q: fc.stringMatching(/^[a-z]{1,12}$/), pageToken: fc.stringMatching(/^[A-Za-z0-9_=-]{1,20}$/) });

async function reset() {
	await wipeTables(TABLES);
	env.YOUTUBE_API_KEY = 'test-key';
	fetchWithRetry.mockReset().mockImplementation(async () => threadList([]));
	vi.spyOn(console, 'error').mockReset().mockImplementation(() => {});
}
beforeEach(reset);

async function expectRefusal(response: Response, status: number, kind: string) {
	expect(response.status).toBe(status);
	expect(await response.json()).toMatchObject({ failure: { kind } });
}

test('a well-formed request returns that page of matches, uncached, with the token for the next one', async () => {
	await fc.assert(
		fc.asyncProperty(askArb, fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { maxLength: 5 }), fc.option(fc.stringMatching(/^[A-Z0-9]{1,8}$/), { nil: null }), async (ask, ids, next) => {
			await reset();
			fetchWithRetry.mockImplementation(async () => threadList(ids.map((id) => threadItem(id, `${ask.q} ${id}`)), next ?? undefined));
			const response = await get(ask);
			expect(response.status).toBe(200);
			expect(response.headers.get('cache-control')).toBe('no-store');
			const body = await response.json();
			expect(body).toEqual({ comments: ids.map((id) => expect.objectContaining({ id, text: `${ask.q} ${id}`, author: `@author-${id}` })), nextPageToken: next });
			const requested = fetchWithRetry.mock.calls.map(([url]) => url);
			expect(requested).toHaveLength(1);
			expect(requested[0].pathname).toMatch(/\/commentThreads$/);
			expect(Object.fromEntries(requested[0].searchParams)).toMatchObject({ videoId: ask.v, searchTerms: ask.q, pageToken: ask.pageToken, key: 'test-key' });
		})
	);
});

test('a request with any part missing or malformed is refused before YouTube is asked', async () => {
	const badArb = fc.oneof(
		fc.record({ v: fc.constantFrom(undefined, '', 'short', 'far-too-long-to-be-one') }),
		fc.record({ q: fc.constantFrom(undefined, '', '   ') }),
		fc.record({ pageToken: fc.constantFrom(undefined, '', '<script>', 'a b') })
	);
	await fc.assert(
		fc.asyncProperty(askArb, badArb, async (ask, bad) => {
			await reset();
			const sent = Object.fromEntries(Object.entries({ ...ask, ...bad }).filter(([, value]) => value !== undefined));
			await expectRefusal(await get(sent), 400, 'v' in bad ? 'invalid_link' : 'invalid_query');
			expect(fetchWithRetry).not.toHaveBeenCalled();
		})
	);
});

test('what went wrong at YouTube, or in the setup, decides the status, and the key stays out of the answer', async () => {
	const REFUSALS = {
		quotaExceeded: [503, 'quota_exhausted'], commentsDisabled: [409, 'comments_disabled'], videoNotFound: [404, 'video_unavailable'], badRequest: [502, 'youtube_refused']
	} as const;
	const failureArb = fc.oneof(
		fc.record({ reason: fc.constantFrom(...(Object.keys(REFUSALS) as (keyof typeof REFUSALS)[])), sent: fc.constantFrom(400, 403) }).map(({ reason, sent }) => ({ reason: reason as string, sent, expected: REFUSALS[reason] as readonly [number, string] })),
		fc.integer({ min: 500, max: 599 }).map((sent) => ({ reason: 'backendError', sent, expected: [502, 'failed'] as readonly [number, string] }))
	);
	await fc.assert(
		fc.asyncProperty(askArb, failureArb, async (ask, { reason, sent, expected: [status, kind] }) => {
			await reset();
			fetchWithRetry.mockImplementation(async () => youtubeError(sent, reason));
			const response = await get(ask);
			expect(await response.clone().text()).not.toContain('test-key');
			expect(response.headers.has('retry-after')).toBe(false);
			await expectRefusal(response, status, kind);

			await reset();
			env.YOUTUBE_API_KEY = undefined;
			await expectRefusal(await get(ask), 500, 'not_configured');
			expect(fetchWithRetry).not.toHaveBeenCalled();
			expect(console.error).toHaveBeenCalled();
		})
	);
});

test('a visitor past the request limit is told how long to wait, and one past the daily videos is refused, while others get through', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(videoArb, { minLength: COMMENT_SEARCH_VIDEO_ALLOWANCE.visitor + 1, maxLength: COMMENT_SEARCH_VIDEO_ALLOWANCE.visitor + 1 }), async (videos) => {
			await reset();
			const ask = (v: string, who: Ask = {}) => get({ v, q: 'zoo', pageToken: 'P2', ...who });
			const spare = videos.at(-1)!;
			for (const v of videos.slice(0, -1)) expect((await ask(v)).status).toBe(200);
			fetchWithRetry.mockClear();
			await expectRefusal(await ask(spare), 403, 'video_limit');
			expect(fetchWithRetry).not.toHaveBeenCalled();
			// Signing in, or being someone else, brings an allowance of its own.
			expect((await ask(spare, { user: { id: 'user-1' } })).status).toBe(200);
			expect((await ask(spare, { ip: '198.51.100.9' })).status).toBe(200);

			for (let used = videos.length + 1; used < COMMENT_SEARCH_LIMIT.requests; used++) expect((await ask(videos[0])).status).toBe(200);
			fetchWithRetry.mockClear();
			const refused = await ask(videos[0]);
			const wait = Number(refused.headers.get('retry-after'));
			expect(wait).toBeGreaterThan(0);
			expect(wait).toBeLessThanOrEqual(COMMENT_SEARCH_LIMIT.windowMinutes * 60);
			expect(await refused.clone().json()).toEqual({ failure: { kind: 'rate_limited', retryAfterSeconds: wait } });
			expect(refused.status).toBe(429);
			expect(fetchWithRetry).not.toHaveBeenCalled();
			expect((await ask(videos[0], { ip: '198.51.100.9' })).status).toBe(200);
		}),
		{ numRuns: 100 }
	);
});
