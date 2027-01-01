// The dashboard's comment finder runs the same chain as the public page; only the network call to YouTube is faked.
import * as fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setupTestDb, wipeTables } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: 'test-key', ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' }));
vi.mock('$env/dynamic/private', () => ({ env }));
const fetchWithRetry = vi.hoisted(() => vi.fn<(input: URL, init?: RequestInit, deadline?: number) => Promise<Response>>());
vi.mock('$lib/server/http', () => ({ fetchWithRetry }));

import { videoList } from '$lib/server/testyoutube';
import { COMMENT_SEARCH_VIDEO_ALLOWANCE } from '$lib/tools/commentSearchLimits';
import { APP_COMMENT_FINDER_PATH } from '$lib/tools/youtube-comment-search-content';
import { load } from './+page.server';

const TABLES = ['memberships', 'organizations', 'public_tool_rate_limits', 'public_tool_video_uses', 'stripe_subscription_periods', 'users'];
setupTestDb(TABLES);

beforeEach(() => {
	fetchWithRetry.mockImplementation(async (url) => videoList({ id: url.searchParams.get('id') }));
});
afterEach(() => {
	fetchWithRetry.mockReset();
});

const visit = fc.record({
	videoId: fc.stringMatching(/^[A-Za-z0-9_-]{11}$/),
	written: fc.constantFrom('nothing', 'id', 'link'),
	maintenance: fc.boolean(),
	userId: fc.option(fc.uuid())
});

test('a signed-in reader searches on their own allowance inside the dashboard; during an outage nothing is called', async () => {
	await fc.assert(
		fc.asyncProperty(visit, async ({ videoId, written, maintenance, userId }) => {
			await wipeTables(TABLES);
			fetchWithRetry.mockClear();
			const url = new URL(APP_COMMENT_FINDER_PATH, 'https://preview.example');
			if (written !== 'nothing') url.searchParams.set('v', written === 'id' ? videoId : `https://youtu.be/${videoId}`);
			const user = userId === null ? null : { id: userId };
			const event = { url, getClientAddress: () => '203.0.113.7', parent: async () => ({ user, maintenance }) };
			const run = load(event as never) as Promise<{ search: { video: { id: string } | null; failure: unknown } | null; allowance: unknown }>;

			if (maintenance || !user) {
				expect(await run).toEqual({ search: null, allowance: { ok: false, failure: { kind: 'failed' } } });
				expect(fetchWithRetry).not.toHaveBeenCalled();
			} else if (written === 'link') {
				const thrown = await run.then(() => null, (error: { status: number; location: string }) => error);
				expect(thrown?.status).toBe(308);
				const target = new URL(thrown!.location, url);
				expect([target.pathname, target.searchParams.get('v')]).toEqual([APP_COMMENT_FINDER_PATH, videoId]);
			} else {
				const { search, allowance } = await run;
				const used = written === 'id' ? 1 : 0;
				expect(allowance).toEqual({ ok: true, allowance: { used, limit: COMMENT_SEARCH_VIDEO_ALLOWANCE.free, tier: 'free' } });
				if (written === 'id') expect(search).toMatchObject({ failure: null, video: { id: videoId } });
				else expect(search).toBeNull();
			}
		}),
		{ numRuns: 100 }
	);
});
