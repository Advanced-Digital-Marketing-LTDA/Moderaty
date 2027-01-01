import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: undefined as string | undefined, ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' }));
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
import './testarbitraries';

const TABLES = ['memberships', 'organizations', 'public_tool_rate_limits', 'public_tool_video_uses', 'stripe_subscription_periods', 'users'];
setupTestDb(TABLES);

const PAGE = { comments: [], nextPageToken: null, skipped: 0 };
const video = (id: string, commentCount: number | null = 5): SearchVideo => ({ id, title: 't', channelTitle: 'c', thumbnailUrl: null, viewCount: 1, commentCount, commentsDisabled: commentCount === null });

async function fresh() {
	vi.restoreAllMocks();
	await wipeTables(TABLES);
	env.YOUTUBE_API_KEY = 'test-key';
	env.MODERATY_DEPLOYMENT = 'official-hosted';
	youtube.fetchSearchVideo.mockReset().mockImplementation(async (id: string) => video(id));
	youtube.searchVideoComments.mockReset().mockResolvedValue(PAGE);
	return vi.spyOn(console, 'error').mockImplementation(() => {});
}

const youtubeCalls = () => youtube.fetchSearchVideo.mock.calls.length + youtube.searchVideoComments.mock.calls.length;

async function seedAccount(userId: string, credits: number | null) {
	await testDb().db.insert(users).values({ id: userId, googleSub: `sub-${userId}`, email: `${userId}@example.test`, displayName: userId });
	await testDb().db.insert(organizations).values({ id: `org-${userId}`, name: 'Team', plan: 'free', creditsRemaining: credits });
	await testDb().db.insert(memberships).values({ userId, orgId: `org-${userId}`, role: 'owner' });
}

const LIMITS = { visitor: 3, free: 3, paid: 25 };
const stepArb = fc.record({
	video: fc.integer({ min: 0, max: 29 }),
	page: fc.boolean(),
	as: fc.constantFrom('visitor', 'account'),
	reply: fc.constantFrom('ok', 'ok', 'ok', 'video_unavailable', 'youtube_refused', 'crash'),
	malformed: fc.constantFrom(false, false, false, false, true)
});

test('each requester gets their own daily videos, only well-formed requests count, and an unknown video gives its slot back', async () => {
	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.array(stepArb, { minLength: 1, maxLength: 40 }), async (paid, steps) => {
			await fresh();
			await seedAccount('user-1', paid ? 10 : null);
			const used = { visitor: new Set<string>(), account: new Set<string>() };
			let counted = 0;

			for (const step of steps) {
				const requester: FinderRequester = { clientAddress: '203.0.113.7', userId: step.as === 'account' ? 'user-1' : null };
				const id = `video-no-${String(step.video).padStart(2, '0')}`;
				const videoId = step.malformed ? 'short' : id;
				const answer = async () => {
					if (step.reply === 'crash') throw new TypeError('boom');
					if (step.reply !== 'ok') throw new CommentSearchError(step.reply, 'refused');
					return step.page ? PAGE : video(id);
				};
				youtube.fetchSearchVideo.mockImplementation(answer);
				youtube.searchVideoComments.mockImplementation(answer);
				const before = youtubeCalls();

				const result = step.page ? await loadCommentPage(requester, { videoId, query: 'q', pageToken: null }) : await loadVideo(requester, videoId);

				const mine = used[step.as];
				const limit = step.as === 'visitor' ? LIMITS.visitor : paid ? LIMITS.paid : LIMITS.free;
				const blocked = step.malformed ? 'invalid_link' : ++counted > COMMENT_SEARCH_LIMIT.requests ? 'rate_limited' : !mine.has(id) && mine.size >= limit ? 'video_limit' : null;
				expect(youtubeCalls() - before).toBe(blocked ? 0 : 1);
				if (blocked) expect(result).toMatchObject({ ok: false, failure: { kind: blocked } });
				else {
					if (step.reply === 'video_unavailable') mine.delete(id);
					else mine.add(id);
					if (step.reply === 'ok') expect(result).toMatchObject({ ok: true });
					else expect(result).toEqual({ ok: false, failure: { kind: step.reply === 'crash' ? 'failed' : step.reply } });
				}
			}
			expect(await videoAllowance({ clientAddress: '203.0.113.7', userId: null })).toEqual({ ok: true, value: { used: used.visitor.size, limit: 3, tier: 'visitor' } });
			expect(await videoAllowance({ clientAddress: '203.0.113.7', userId: 'user-1' })).toEqual({ ok: true, value: { used: used.account.size, limit: paid ? 25 : 3, tier: paid ? 'paid' : 'free' } });
		}),
		{ numRuns: 100 }
	);
});

test('a visitor past the request limit is told to wait and nothing is fetched, while others are served', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(fc.ipV4(), { minLength: 2, maxLength: 2 }), fc.integer({ min: 1, max: 5 }), async ([address, other], extra) => {
			await fresh();
			const ask = (clientAddress: string) => loadVideo({ clientAddress, userId: null }, 'jNQXAC9IVRw');
			for (let i = 0; i < COMMENT_SEARCH_LIMIT.requests; i++) expect((await ask(address)).ok).toBe(true);
			const before = youtubeCalls();

			for (let i = 0; i < extra; i++) {
				const refused = await ask(address);
				expect(refused).toMatchObject({ ok: false, failure: { kind: 'rate_limited' } });
				expect(refused.ok === false && refused.failure.retryAfterSeconds).toBeGreaterThan(0);
			}

			expect(youtubeCalls()).toBe(before);
			expect((await ask(other)).ok).toBe(true);
		}),
		{ numRuns: 100 }
	);
});

test('a request that cannot be served is a failure value, logged when unexpected, with a time budget on each call', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('no key', 'unknown billing', 'crash', 'none'), async (problem) => {
			const error = await fresh();
			await seedAccount('user-1', 1);
			if (problem === 'no key') env.YOUTUBE_API_KEY = undefined;
			if (problem === 'unknown billing') env.MODERATY_DEPLOYMENT = '';
			if (problem === 'crash') youtube.fetchSearchVideo.mockRejectedValue(new TypeError('boom'));
			const requester = { clientAddress: '203.0.113.7', userId: 'user-1' };
			const before = Date.now();

			const result = await loadVideo(requester, 'jNQXAC9IVRw');

			if (problem === 'none') {
				expect(result).toEqual({ ok: true, value: video('jNQXAC9IVRw') });
				const [id, key, deadline] = youtube.fetchSearchVideo.mock.calls[0];
				expect([id, key]).toEqual(['jNQXAC9IVRw', 'test-key']);
				expect(deadline).toBeGreaterThanOrEqual(before + 15_000);
				expect(deadline).toBeLessThanOrEqual(Date.now() + 15_000);
			} else {
				expect(result).toEqual({ ok: false, failure: { kind: problem === 'no key' ? 'not_configured' : 'failed' } });
				expect(error).toHaveBeenCalled();
				expectInformativeLogs(error);
				if (problem !== 'crash') expect(youtubeCalls()).toBe(0);
				if (problem === 'unknown billing') expect(await videoAllowance(requester)).toEqual({ ok: false, failure: { kind: 'failed' } });
			}
		})
	);
});

test('a video is unsearchable exactly when its comments are off or there are none', () => {
	fc.assert(
		fc.property(fc.option(fc.nat(5)), (count) => {
			const expected = count === null ? { kind: 'comments_disabled' } : count === 0 ? { kind: 'no_comments' } : null;
			expect(unsearchable(video('jNQXAC9IVRw', count))).toEqual(expected);
		})
	);
});
