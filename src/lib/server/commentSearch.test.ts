import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const env = vi.hoisted(() => ({ YOUTUBE_API_KEY: undefined as string | undefined }));
vi.mock('$env/dynamic/private', () => ({ env }));
const fetchWithRetry = vi.hoisted(() => vi.fn<(input: URL, init?: RequestInit, deadline?: number) => Promise<Response>>());
vi.mock('$lib/server/http', () => ({ fetchWithRetry }));

import { CommentSearchError, fetchSearchVideo, searchVideoComments, youtubeApiKey } from './commentSearch';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { commentItem, youtubeJson } from './testyoutube';
import './testarbitraries';

const videoIdArb = fc.stringMatching(/^[A-Za-z0-9_-]{11}$/);
const badVideoIdArb = fc.string({ maxLength: 20 }).filter((id) => !/^[A-Za-z0-9_-]{11}$/.test(id));
const wordArb = fc.stringMatching(/^[A-Za-z0-9]{1,20}$/);
const tokenArb = fc.stringMatching(/^[A-Za-z0-9_=-]{1,30}$/);

/** Fresh console spies and fetch for one generated case. */
function fresh(response?: () => Response) {
	vi.restoreAllMocks();
	fetchWithRetry.mockReset();
	if (response) fetchWithRetry.mockImplementation(async () => response());
	return { error: vi.spyOn(console, 'error').mockImplementation(() => {}), warn: vi.spyOn(console, 'warn').mockImplementation(() => {}) };
}

/** 'ok' plus the value, or the kind of search failure. */
async function outcome<T>(work: () => Promise<T> | T): Promise<{ value: T } | { kind: string }> {
	try {
		return { value: await work() };
	} catch (error) {
		if (error instanceof CommentSearchError) return { kind: error.kind };
		throw error;
	}
}

test('the API key is the trimmed setting, and a blank one fails loudly', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.string(), { nil: undefined }), async (value) => {
			const { error } = fresh();
			env.YOUTUBE_API_KEY = value;

			const result = await outcome(youtubeApiKey);

			if (value?.trim()) expect(result).toEqual({ value: value.trim() });
			else {
				expect(result).toEqual({ kind: 'not_configured' });
				expect(error).toHaveBeenCalled();
				expectInformativeLogs(error);
			}
		})
	);
});

const rarely = <T>(good: fc.Arbitrary<T>, bad: fc.Arbitrary<unknown>) => fc.oneof({ arbitrary: good, weight: 6 }, { arbitrary: bad, weight: 1 });

const imageArb = (host: string) =>
	fc.oneof(
		fc.constant(undefined),
		fc.record({ scheme: fc.constantFrom('https', 'http'), host: fc.constantFrom(host, `evil.${host}`, 'tracker.example'), path: wordArb }).map(({ scheme, host: name, path }) => `${scheme}://${name}/${path}`),
		wordArb
	);
const allowed = (host: string, url: string | undefined) => (url?.startsWith(`https://${host}/`) ? url : null);

// What YouTube may send as a count: valid ones, and everything that is not a non-negative whole number.
const countArb = rarely(
	fc.oneof(fc.constant(undefined), fc.nat(1_000_000_000), fc.nat(1_000_000_000).map(String)),
	fc.constantFrom('-1', 'lots', '', '1.5', -1, 1.5, true)
);
const goodCount = (count: unknown) => count === undefined || /^\d+$/.test(String(count)) && (typeof count === 'string' || typeof count === 'number');
const counted = (count: unknown) => (count === undefined ? null : Number(count));

test('a video is read field by field, and anything malformed fails the call', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				id: videoIdArb,
				answered: rarely(fc.constant('same'), fc.constantFrom('other', 'none')),
				title: fc.oneof({ arbitrary: wordArb, weight: 4 }, { arbitrary: fc.constantFrom(undefined, '', 42), weight: 1 }),
				channelTitle: fc.option(wordArb, { nil: undefined }),
				thumbnails: fc.record({ medium: imageArb('i.ytimg.com'), high: imageArb('i.ytimg.com'), default: imageArb('i.ytimg.com') }),
				emptySizes: fc.boolean(),
				viewCount: countArb,
				commentCount: countArb,
				key: wordArb
			}),
			async (world) => {
				const thumbnails = Object.fromEntries(Object.entries(world.thumbnails).map(([size, url]) => [size, url === undefined && !world.emptySizes ? undefined : { url }]));
				const item = {
					id: world.answered === 'other' ? `${world.id}x` : world.id,
					snippet: { title: world.title, channelTitle: world.channelTitle, thumbnails },
					statistics: { viewCount: world.viewCount, commentCount: world.commentCount }
				};
				fresh(() => youtubeJson({ items: world.answered === 'none' ? [] : [item] }));
				const deadline = Date.now() + 60_000;

				const result = await outcome(() => fetchSearchVideo(world.id, world.key, deadline));

				const [url, , sent] = fetchWithRetry.mock.calls[0];
				expect(url.origin + url.pathname).toBe('https://www.googleapis.com/youtube/v3/videos');
				expect(Object.fromEntries(url.searchParams)).toEqual({ part: 'snippet,statistics', id: world.id, key: world.key });
				expect(sent).toBe(deadline);
				if (world.answered === 'none') expect(result).toEqual({ kind: 'video_unavailable' });
				else if (world.answered === 'other' || typeof world.title !== 'string' || !world.title || !goodCount(world.viewCount) || !goodCount(world.commentCount)) {
					expect(result).toEqual({ kind: 'failed' });
				} else {
					const { medium, high, default: small } = world.thumbnails;
					expect(result).toEqual({
						value: {
							id: world.id,
							title: world.title,
							channelTitle: world.channelTitle ?? '',
							thumbnailUrl: [medium, high, small].map((link) => allowed('i.ytimg.com', link)).find(Boolean) ?? null,
							viewCount: counted(world.viewCount),
							commentCount: counted(world.commentCount),
							commentsDisabled: world.commentCount === undefined
						}
					});
				}
			}
		)
	);
});

const reasonArb = fc.constantFrom('quotaExceeded', 'dailyLimitExceeded', 'commentsDisabled', 'videoNotFound', 'forbidden', 'processingFailure');

test('every refusal maps to one failure, logged with the video and never the key', async () => {
	await fc.assert(
		fc.asyncProperty(
			videoIdArb,
			fc.integer({ min: 400, max: 599 }),
			fc.oneof(reasonArb.map((reason) => ({ reason, body: JSON.stringify({ error: { errors: [{ reason }] } }) })), fc.constantFrom('oops', '{}', 'null').map((body) => ({ reason: null, body }))),
			async (videoId, status, { reason, body }) => {
				const { error } = fresh(() => new Response(body, { status }));

				const result = await outcome(() => searchVideoComments({ videoId, query: 'zoo', pageToken: null }, 'secret-key', 0));

				const kind =
					reason === 'quotaExceeded' || reason === 'dailyLimitExceeded' ? 'quota_exhausted'
					: reason === 'commentsDisabled' ? 'comments_disabled'
					: reason === 'videoNotFound' || status === 404 ? 'video_unavailable'
					: status < 500 ? 'youtube_refused'
					: 'failed';
				expect(result).toEqual({ kind });
				const logged = error.mock.calls.join();
				expect(logged).toContain(videoId);
				expect(logged).toContain(String(status));
				expect(logged).not.toContain('secret-key');
			}
		)
	);
});

test('a request that fails to complete or returns no usable list is a logged failure', async () => {
	await fc.assert(
		fc.asyncProperty(videoIdArb, fc.constantFrom('dropped', 'not json', '{}', 'null', '{"items":{}}'), async (videoId, body) => {
			const { error } = fresh(() => new Response(body));
			if (body === 'dropped') fetchWithRetry.mockRejectedValue(new Error('socket hang up'));

			expect(await outcome(() => fetchSearchVideo(videoId, 'secret-key', 0))).toEqual({ kind: 'failed' });
			expect(error).toHaveBeenCalled();
			expectInformativeLogs(error);
			expect(error.mock.calls.join()).not.toContain('secret-key');
		})
	);
});

const queryArb = fc.oneof(wordArb, fc.constantFrom('', '   '), fc.integer({ min: 199, max: 202 }).map((length) => 'q'.repeat(length)));

test('a search reaches YouTube only when the video, text and page token are well formed, with the text trimmed', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.oneof({ arbitrary: videoIdArb, weight: 4 }, { arbitrary: badVideoIdArb, weight: 1 }),
			queryArb,
			fc.constantFrom('', ' ', '  '),
			fc.oneof(fc.constant(null), tokenArb, fc.constantFrom('has space', 'a<b', 'x'.repeat(1025))),
			async (videoId, query, pad, pageToken) => {
				fresh(() => youtubeJson({ items: [] }));

				const result = await outcome(() => searchVideoComments({ videoId, query: `${pad}${query}${pad}`, pageToken }, 'key', 7));

				const text = query.trim();
				const badId = !/^[A-Za-z0-9_-]{11}$/.test(videoId);
				const badRest = !text || text.length > 200 || (pageToken !== null && !/^[\w=-]{1,1024}$/.test(pageToken));
				if (badId || badRest) {
					expect(result).toEqual({ kind: badId ? 'invalid_link' : 'invalid_query' });
					if (badId) expect(await outcome(() => fetchSearchVideo(videoId, 'key', 7))).toEqual({ kind: 'invalid_link' });
					expect(fetchWithRetry).not.toHaveBeenCalled();
				} else {
					const url = fetchWithRetry.mock.calls[0][0];
					expect(url.origin + url.pathname).toBe('https://www.googleapis.com/youtube/v3/commentThreads');
					expect(Object.fromEntries(url.searchParams)).toEqual({
						part: 'snippet,replies', videoId, searchTerms: text, order: 'time', textFormat: 'plainText', maxResults: '20', key: 'key',
						...(pageToken ? { pageToken } : {})
					});
					expect(result).toEqual({ value: { comments: [], nextPageToken: null, skipped: 0 } });
				}
			}
		)
	);
});

// A comment as YouTube may send it: each field is usually good.
const commentArb = fc.record({
	text: rarely(fc.record({ matches: fc.boolean() }), fc.constantFrom('', 42)),
	publishedAt: rarely(fc.constant('2026-12-06T10:00:00Z'), fc.constantFrom('yesterday', 5)),
	likeCount: rarely(fc.option(fc.nat(9999), { nil: undefined }), fc.constantFrom(-1, 'many')),
	author: fc.option(wordArb, { nil: undefined }),
	avatar: imageArb('yt3.ggpht.com'),
	broken: rarely(fc.constant(false), fc.constant(true))
});
type CommentSpec = typeof commentArb extends fc.Arbitrary<infer T> ? T : never;
const threadArb = fc.record({ noReplies: fc.constantFrom(undefined, null, {}, { comments: 'none' }, 'none'), top: commentArb, replies: fc.array(commentArb, { maxLength: 3 }), total: rarely(fc.option(fc.nat(99), { nil: undefined }), fc.constantFrom(-2, 'x')), broken: rarely(fc.constant(false), fc.constant(true)) });

test('each well-formed comment becomes a card, replies only when they contain the text, and the rest are counted as skipped', async () => {
	await fc.assert(
		fc.asyncProperty(videoIdArb, fc.stringMatching(/^[a-z]{3,8}$/), fc.array(threadArb, { maxLength: 4 }), fc.option(rarely(tokenArb, fc.constant('bad token!')), { nil: undefined }), async (videoId, needle, threads, next) => {
			// Digits never match the all-letter search text, so only `matches` decides.
			const build = (spec: CommentSpec, id: string) => {
				if (spec.broken) return null;
				const text = typeof spec.text === 'object' && spec.text !== null ? `1 ${(spec.text as { matches: boolean }).matches ? needle.toUpperCase() : '2'} 3` : spec.text;
				return commentItem(id, text as string, { publishedAt: spec.publishedAt, likeCount: spec.likeCount, authorDisplayName: spec.author, authorProfileImageUrl: spec.avatar });
			};
			const items = threads.map((thread, i) =>
				thread.broken ? null : { id: `t${i}`, snippet: { topLevelComment: build(thread.top, `t${i}`), totalReplyCount: thread.total }, replies: thread.replies.length ? { comments: thread.replies.map((reply, j) => build(reply, `t${i}.r${j}`)) } : thread.noReplies }
			);
			const { warn } = fresh(() => youtubeJson({ items, nextPageToken: next }));

			const result = await outcome(() => searchVideoComments({ videoId, query: needle, pageToken: null }, 'key', 0));

			if (next === 'bad token!') {
				expect(result).toEqual({ kind: 'failed' });
			} else {
				const good = (spec: CommentSpec) => !spec.broken && typeof spec.text === 'object' && spec.publishedAt === '2026-12-06T10:00:00Z' && spec.likeCount !== -1 && spec.likeCount !== 'many';
				const card = (spec: CommentSpec, id: string, isReply: boolean, replyCount: number | null) => ({
					id, isReply, replyCount,
					author: spec.author ?? 'Unknown author',
					avatarUrl: allowed('yt3.ggpht.com', spec.avatar),
					publishedAt: spec.publishedAt,
					text: `1 ${(spec.text as { matches: boolean }).matches ? needle.toUpperCase() : '2'} 3`,
					likeCount: spec.likeCount ?? null,
					url: `https://www.youtube.com/watch?v=${videoId}&lc=${id}`
				});
				const cards: unknown[] = [];
				let skipped = 0;
				for (const [i, thread] of threads.entries()) {
					const total = thread.total;
					if (thread.broken || total === -2 || total === 'x' || !good(thread.top)) {
						skipped++;
						continue;
					}
					cards.push(card(thread.top, `t${i}`, false, (total as number | undefined) ?? null));
					thread.replies.forEach((reply, j) => {
						if (!good(reply)) skipped++;
						else if ((reply.text as { matches: boolean }).matches) cards.push(card(reply, `t${i}.r${j}`, true, null));
					});
				}
				expect(result).toEqual({ value: { comments: cards, nextPageToken: next ?? null, skipped } });
				expect(warn.mock.calls).toHaveLength(skipped > 0 ? 1 : 0);
				if (skipped > 0) expect(warn.mock.calls[0][0]).toContain(`skipped ${skipped} malformed item(s)`);
			}
		})
	);
});
