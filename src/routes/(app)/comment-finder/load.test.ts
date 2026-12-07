// The dashboard's comment finder runs the same chain as the public page; only the network call to YouTube is faked.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setupTestDb } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: 'test-key', ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' }));
vi.mock('$env/dynamic/private', () => ({ env }));
const fetchWithRetry = vi.hoisted(() => vi.fn<(input: URL, init?: RequestInit, deadline?: number) => Promise<Response>>());
vi.mock('$lib/server/http', () => ({ fetchWithRetry }));

import { TEST_VIDEO_ID, videoList } from '$lib/server/testyoutube';
import { load } from './+page.server';

setupTestDb(['memberships', 'organizations', 'public_tool_rate_limits', 'public_tool_video_uses', 'stripe_subscription_periods', 'users']);

function run(search: string, layout: { user: { id: string } | null; maintenance: boolean }) {
	const event = { url: new URL(`https://preview.example/comment-finder${search}`), getClientAddress: () => '203.0.113.7', parent: async () => layout };
	return load(event as never) as Promise<Record<string, unknown>>;
}

beforeEach(() => {
	fetchWithRetry.mockImplementation(async () => videoList());
});
afterEach(() => {
	fetchWithRetry.mockReset();
});

describe('the dashboard comment finder load', () => {
	test('loads a video on a free account allowance of 3', async () => {
		const data = await run(`?v=${TEST_VIDEO_ID}`, { user: { id: 'user-1' }, maintenance: false });
		expect(data.search).toMatchObject({ failure: null, video: { id: TEST_VIDEO_ID } });
		expect(data.allowance).toEqual({ ok: true, allowance: { used: 1, limit: 3, tier: 'free' } });
	});

	test('a full link redirects to the dashboard page, not the public one', async () => {
		await expect(run(`?v=${encodeURIComponent(`https://youtu.be/${TEST_VIDEO_ID}`)}`, { user: { id: 'user-1' }, maintenance: false })).rejects.toMatchObject({
			status: 303,
			location: `/comment-finder?v=${TEST_VIDEO_ID}`
		});
	});

	test('during a database outage nothing is called and the page shows a failure', async () => {
		expect(await run(`?v=${TEST_VIDEO_ID}`, { user: null, maintenance: true })).toEqual({ search: null, allowance: { ok: false, failure: { kind: 'failed' } } });
		expect(fetchWithRetry).not.toHaveBeenCalled();
	});
});
