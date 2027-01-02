import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { CommentNotFoundError, HandleNotFoundError, YoutubeWriteRefusedError, deleteComment, fetchNewComments, fetchVideoMetadata, refreshAccessToken, resolveHandleChannelId, setModerationStatus } from './youtube';

// YouTube caps an id list at 50.
const ID_CAP = 50;
const chunks = <T>(list: T[]) => Array.from({ length: Math.ceil(list.length / ID_CAP) }, (_, i) => list.slice(i * ID_CAP, (i + 1) * ID_CAP));
const idsArb = fc.uniqueArray(fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/), { maxLength: 130, size: 'max' });
const tokenArb = fc.stringMatching(/^[A-Za-z0-9._-]{1,20}$/);

interface Call { url: URL; method: string; headers: Record<string, string>; body: string }
function stubFetch(answer: (call: Call) => Response | Promise<Response>) {
	const calls: Call[] = [];
	vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
		const call = { url: new URL(input), method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: String(init.body ?? '') };
		calls.push(call);
		return answer(call);
	});
	return calls;
}
const settled = <T>(promise: Promise<T>) => promise.then(() => undefined, (error: unknown) => error as Error);

beforeEach(() => {
	mocks.env.GOOGLE_CLIENT_ID = 'client-id';
	mocks.env.GOOGLE_CLIENT_SECRET = 'client-secret';
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const instantArb = fc.integer({ min: Date.UTC(1960, 0, 1), max: Date.UTC(2035, 0, 1) });
/** The same instant written with an arbitrary UTC offset. */
const written = (instant: number, offsetHours: number) =>
	offsetHours === 0 ? new Date(instant).toISOString() : new Date(instant + offsetHours * 3_600_000).toISOString().replace('Z', `${offsetHours < 0 ? '-' : '+'}${String(Math.abs(offsetHours)).padStart(2, '0')}:00`);
const offsetArb = fc.integer({ min: -12, max: 12 });

const comment = (id: string, publishedAt: unknown) => ({
	id: `thread-${id}`,
	snippet: { topLevelComment: { id, snippet: { videoId: `video-${id}`, authorChannelId: { value: `author-${id}` }, authorDisplayName: `Author ${id}`, textDisplay: `text ${id}`, publishedAt } } }
});

test('pages are walked in time order until the page limit, the last page, or a comment older than the cursor', async () => {
	const pagesArb = fc.array(fc.array(fc.record({ instant: instantArb, offset: offsetArb }), { maxLength: 4 }), { minLength: 1, maxLength: 6 });
	const cursorArb = fc.option(fc.record({ pick: fc.nat(), shift: fc.constantFrom(-1, 0, 1), offset: offsetArb }), { nil: null });
	await fc.assert(
		fc.asyncProperty(pagesArb, cursorArb, fc.integer({ min: 1, max: 5 }), fc.option(tokenArb, { nil: null }), tokenArb, async (raw, chosen, maxPages, start, accessToken) => {
			// Newest first across the whole list, as order=time returns it.
			const instants = raw.flat().map((entry) => entry.instant).sort((a, b) => b - a);
			let n = 0;
			const pages = raw.map((page) => page.map((entry) => ({ id: `c${n}`, instant: instants[n++], offset: entry.offset })));
			const cursorMs = chosen === null || instants.length === 0 ? null : instants[chosen.pick % instants.length] + chosen.shift;
			const calls = stubFetch(({ url }) => {
				const sent = url.searchParams.get('pageToken');
				const index = sent === null || sent === start ? 0 : Number(sent.slice(5));
				const items = pages[index].map((c) => comment(c.id, written(c.instant, c.offset)));
				return Response.json({ items, nextPageToken: index + 1 < pages.length ? `page-${index + 1}` : null });
			});
			const result = await fetchNewComments('channel', accessToken, cursorMs === null ? null : written(cursorMs, chosen!.offset), { maxPages, pageToken: start });

			const expected: string[] = [];
			let fetched = 0;
			let reached = false;
			while (fetched < Math.min(maxPages, pages.length) && !reached) {
				for (const c of pages[fetched++]) {
					if (cursorMs !== null && c.instant < cursorMs) { reached = true; break; }
					expected.push(c.id);
				}
			}
			expect(result.comments.map((c) => c.id)).toEqual(expected);
			expect(result).toMatchObject({ reachedCursor: reached, nextPageToken: reached || fetched === pages.length ? null : `page-${fetched}` });
			expect(calls.map((call) => call.url.searchParams.get('pageToken'))).toEqual(Array.from({ length: fetched }, (_, i) => (i === 0 ? start : `page-${i}`)));
			for (const call of calls) {
				expect(call.url.pathname).toBe('/youtube/v3/commentThreads');
				expect(Object.fromEntries(call.url.searchParams)).toMatchObject({ part: 'snippet', allThreadsRelatedToChannelId: 'channel', order: 'time', maxResults: '100', textFormat: 'plainText' });
				expect(call.headers.Authorization).toBe(`Bearer ${accessToken}`);
			}
		}),
		{ numRuns: 200 }
	);
});

test('the page limit is three when none is given', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 4, max: 8 }), async (total) => {
			let served = 0;
			const calls = stubFetch(() => Response.json({ items: [], nextPageToken: ++served < total ? `page-${served}` : null }));
			await expect(fetchNewComments('channel', 'token', null)).resolves.toEqual({ comments: [], reachedCursor: false, nextPageToken: 'page-3' });
			expect(calls).toHaveLength(3);
		}),
		{ numRuns: 100 }
	);
});

test('a degraded comment is kept and warned about, one that cannot be moderated is skipped, and siblings are untouched', async () => {
	const bad = fc.constantFrom(undefined, null, '', 7);
	const good = <T>(value: T) => fc.constant({ value });
	const field = <T>(value: T, faults: fc.Arbitrary<unknown> = bad) => fc.oneof({ weight: 5, arbitrary: good(value as unknown) }, { weight: 1, arbitrary: faults.map((fault) => ({ value: fault })) });
	const itemArb = fc.record({
		text: fc.string({ minLength: 1, maxLength: 900 }),
		id: field('id'),
		threadId: field('thread'),
		body: field('body'),
		publishedAt: field('2026-01-04T00:00:00.000Z', fc.oneof(bad, fc.constant('not-a-date'))),
		videoId: field('video'),
		threadVideoId: field('thread-video'),
		channel: field({ value: 'author' }, fc.constantFrom(undefined, null, 'plain', 7, [{ value: 'x' }], {}, { value: '' }, { value: 9 })),
		name: field('Author')
	});
	await fc.assert(
		fc.asyncProperty(fc.array(itemArb, { minLength: 1, maxLength: 5 }), async (specs) => {
			const items = specs.map((spec, i) => ({
				id: spec.threadId.value === 'thread' ? `thread-${i}` : spec.threadId.value,
				snippet: {
					videoId: spec.threadVideoId.value,
					topLevelComment: {
						id: spec.id.value === 'id' ? `c${i}` : spec.id.value,
						snippet: { textDisplay: spec.body.value === 'body' ? spec.text : spec.body.value, publishedAt: spec.publishedAt.value, videoId: spec.videoId.value, authorChannelId: spec.channel.value, authorDisplayName: spec.name.value }
					}
				}
			}));
			stubFetch(() => Response.json({ items }));
			vi.mocked(console.warn).mockClear();
			const result = await fetchNewComments('channel', 'token', null);

			const expected: unknown[] = [];
			let warnings = 0;
			specs.forEach((spec, i) => {
				if (spec.id.value !== 'id' || spec.threadId.value !== 'thread' || spec.body.value !== 'body' || spec.publishedAt.value !== '2026-01-04T00:00:00.000Z') {
					warnings += 1;
				} else {
					const videoId = spec.videoId.value === 'video' ? 'video' : spec.threadVideoId.value === 'thread-video' ? 'thread-video' : null;
					const known = (spec.channel.value as { value?: unknown })?.value === 'author';
					const named = spec.name.value === 'Author';
					warnings += [videoId !== null, known, named].filter((present) => !present).length;
					expected.push({ id: `c${i}`, threadId: `thread-${i}`, videoId, authorChannelId: known ? 'author' : '', authorName: named ? 'Author' : '[unavailable author]', text: spec.text, publishedAt: '2026-01-04T00:00:00.000Z' });
				}
			});
			expect(result.comments).toEqual(expected);
			expect(console.warn).toHaveBeenCalledTimes(warnings);
			expectInformativeLogs(console.warn);
		}),
		{ numRuns: 300 }
	);
});

test('a list response that is not well formed fails the call instead of reading as no comments', async () => {
	const itemArb = fc.constantFrom(null, 42, 'x', [], {}, { snippet: null }, { snippet: 42 }, { snippet: [] }, { snippet: {} }, { snippet: { topLevelComment: null } }, { snippet: { topLevelComment: {} } }, { snippet: { topLevelComment: { snippet: 'x' } } });
	const bodyArb = fc.oneof(
		fc.constantFrom('not json', '', '[]', 'null', '"items"', '{}', '{"items":{}}', '{"items":"x"}', '{"items":[],"nextPageToken":42}', '{"items":[],"nextPageToken":""}'),
		itemArb.map((item) => JSON.stringify({ items: [item] }))
	);
	await fc.assert(
		fc.asyncProperty(bodyArb, fc.boolean(), async (body, includeReplies) => {
			stubFetch(() => new Response(body));
			await expect(fetchNewComments('channel', 'token', null, { includeReplies })).rejects.toThrow('commentThreads.list');
		}),
		{ numRuns: 100 }
	);
});

test('a cursor that is not a timestamp is rejected before any request', async () => {
	const calls = stubFetch(() => Response.json({ items: [] }));
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z ]{1,12}$/), async (cursor) => {
			await expect(fetchNewComments('channel', 'token', cursor)).rejects.toThrow('cursor is invalid');
		})
	);
	expect(calls).toEqual([]);
});

const videoArb = fc.record({
	fault: fc.constantFrom('none', 'none', 'none', 'item', 'id', 'snippet', 'title-missing', 'title-empty', 'title-number'),
	description: fc.oneof(fc.string({ maxLength: 20 }), fc.string({ minLength: 495, maxLength: 700 }), fc.constantFrom(undefined, null, 42))
});

test('video metadata is asked for in parallel batches of 50, with descriptions cut to 500 and bad items left out loudly', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(videoArb, { maxLength: 130, size: 'max' }), async (videos) => {
			const ids = videos.map((_, i) => `v${i}`);
			const release: (() => void)[] = [];
			const calls = stubFetch(({ url }) => {
				const items = url.searchParams.get('id')!.split(',').map((id) => {
					const { fault, description } = videos[Number(id.slice(1))];
					if (fault === 'item') return null;
					const title = fault === 'title-empty' ? '' : fault === 'title-number' ? 3 : fault === 'title-missing' ? undefined : `title ${id}`;
					return { id: fault === 'id' ? undefined : id, snippet: fault === 'snippet' ? undefined : { title, description } };
				});
				return new Promise<Response>((resolve) => release.push(() => resolve(Response.json({ items }))));
			});
			vi.mocked(console.warn).mockClear();
			const pending = fetchVideoMetadata(ids, 'token');
			// Every batch is in flight before any has answered.
			expect(calls.map((call) => call.url.searchParams.get('id')!.split(','))).toEqual(chunks(ids));
			for (const call of calls) expect(call.url.searchParams.get('part')).toBe('snippet');
			for (const answer of release) answer();
			const good = ids.filter((_, i) => videos[i].fault === 'none');
			expect([...(await pending)]).toEqual(good.map((id) => {
				const { description } = videos[Number(id.slice(1))];
				return [id, { title: `title ${id}`, description: typeof description === 'string' ? description.slice(0, 500) : '' }];
			}));
			expect(console.warn).toHaveBeenCalledTimes(ids.length - good.length);
			expectInformativeLogs(console.warn);
		}),
		{ numRuns: 100 }
	);
});

test('a video list that fails or is not well formed fails the call', async () => {
	const answerArb = fc.oneof(
		fc.constantFrom('not json', '[]', 'null', '{}', '{"items":{}}').map((body) => ({ body, status: 200 })),
		// invalid_grant only means an expired grant when the token endpoint says it.
		fc.constantFrom(400, 401, 403, 404).map((status) => ({ body: '{"error":"invalid_grant"}', status }))
	);
	await fc.assert(
		fc.asyncProperty(answerArb, async ({ body, status }) => {
			stubFetch(() => new Response(body, { status }));
			const error = await settled(fetchVideoMetadata(['v1'], 'token'));
			expect(error!.message).toContain('videos.list');
			expect(error!.name).toBe('Error');
		}),
		{ numRuns: 100 }
	);
});

const statusArb = fc.constantFrom('heldForReview' as const, 'rejected' as const, 'published' as const);

test('a moderation change posts every id once in batches of 50, banning only when asked', async () => {
	await fc.assert(
		fc.asyncProperty(idsArb, statusArb, fc.boolean(), tokenArb, async (ids, status, ban, accessToken) => {
			const calls = stubFetch(() => new Response(null, { status: 204 }));
			await setModerationStatus(ids, status, ban, accessToken);
			expect(calls.map((call) => call.url.searchParams.get('id')!.split(','))).toEqual(chunks(ids));
			for (const call of calls) {
				expect(call.url.pathname).toBe('/youtube/v3/comments/setModerationStatus');
				expect(call.method).toBe('POST');
				expect(call.url.searchParams.get('moderationStatus')).toBe(status);
				expect(call.url.searchParams.get('banAuthor')).toBe(ban ? 'true' : null);
				expect(call.headers.Authorization).toBe(`Bearer ${accessToken}`);
			}
		}),
		{ numRuns: 100 }
	);
});

test('a delete names exactly the given comment, and an already deleted one counts as done', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string({ minLength: 1, unit: 'grapheme' }), fc.constantFrom(200, 204, 404), async (id, status) => {
			const calls = stubFetch(() => new Response(null, { status }));
			await expect(deleteComment(id, 'token')).resolves.toBeUndefined();
			expect(calls.map((call) => [call.method, call.url.pathname, [...call.url.searchParams]])).toEqual([['DELETE', '/youtube/v3/comments', [['id', id]]]]);
		})
	);
});

test('a failed write says whether YouTube refused it, cannot find the comment, or may have applied it', async () => {
	await fc.assert(
		fc.asyncProperty(idsArb.filter((ids) => ids.length > 0), fc.nat(), fc.constantFrom(400, 401, 403, 404, 405, 409, 422, 429, 500, 502, 503), fc.boolean(), tokenArb, async (ids, pick, status, remove, detail) => {
			const failing = remove ? 0 : pick % chunks(ids).length;
			let sent = 0;
			const calls = stubFetch(() => new Response(sent++ === failing ? detail : null, { status: sent - 1 === failing ? status : 200 }));
			const error = await settled(remove ? deleteComment(ids[0], 'token', undefined, true) : setModerationStatus(ids, 'rejected', false, 'token', undefined, true));
			expect(calls).toHaveLength(failing + 1);
			if (status === 404 && remove) return void expect(error).toBeUndefined();
			if (status === 404) {
				expect(error).toBeInstanceOf(CommentNotFoundError);
				expect((error as CommentNotFoundError).commentIds).toEqual(chunks(ids)[failing]);
				expect(error!.message.split(/[\s,]+/)).toEqual(expect.arrayContaining(chunks(ids)[failing]));
			} else {
				expect(error).not.toBeInstanceOf(CommentNotFoundError);
				expect(error instanceof YoutubeWriteRefusedError).toBe([400, 401, 403, 405, 422, 429].includes(status));
				if (error instanceof YoutubeWriteRefusedError) expect(error.name).toBe(YoutubeWriteRefusedError.name);
				expect(error!.message).toContain(String(status));
				expect(error!.message).toContain(detail);
			}
		}),
		{ numRuns: 200 }
	);
});

test('a single-attempt write is never sent again, whatever goes wrong', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom<'transport' | number>('transport', 429, 500, 503), fc.boolean(), async (failure, remove) => {
			vi.useFakeTimers();
			let sent = 0;
			const calls = stubFetch(() => {
				if (sent++ > 0) return new Response(null, { status: 204 });
				if (failure === 'transport') throw new TypeError('connection lost');
				return new Response('', { status: failure });
			});
			const write = settled(remove ? deleteComment('c', 'token', undefined, true) : setModerationStatus(['c'], 'rejected', false, 'token', undefined, true));
			await vi.runAllTimersAsync();
			expect(await write).toBeInstanceOf(Error);
			expect(calls).toHaveLength(1);
			vi.useRealTimers();
		}),
		{ numRuns: 100 }
	);
});

test('outside a single attempt, a read or write that fails in transit is tried again', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom<'transport' | number>('transport', 503), fc.constantFrom('read', 'hold', 'delete'), async (failure, operation) => {
			vi.useFakeTimers();
			let sent = 0;
			const calls = stubFetch(() => {
				if (sent++ > 0) return operation === 'read' ? Response.json({ items: [] }) : new Response(null, { status: 204 });
				if (failure === 'transport') throw new TypeError('connection lost');
				return new Response('', { status: failure });
			});
			const run = operation === 'read' ? fetchNewComments('channel', 'token', null) : operation === 'hold' ? setModerationStatus(['c'], 'heldForReview', false, 'token') : deleteComment('c', 'token');
			const outcome = settled<unknown>(run);
			await vi.runAllTimersAsync();
			expect(await outcome).toBeUndefined();
			expect(calls).toHaveLength(2);
			vi.useRealTimers();
		}),
		{ numRuns: 100 }
	);
});

const secretArb = fc.string({ minLength: 1, unit: 'grapheme' });

test('a token refresh sends exactly the refresh grant and returns the new token', async () => {
	await fc.assert(
		fc.asyncProperty(secretArb, secretArb, secretArb, tokenArb, async (clientId, clientSecret, refreshToken, fresh) => {
			mocks.env.GOOGLE_CLIENT_ID = clientId;
			mocks.env.GOOGLE_CLIENT_SECRET = clientSecret;
			const calls = stubFetch(() => Response.json({ access_token: fresh }));
			await expect(refreshAccessToken(refreshToken)).resolves.toBe(fresh);
			expect(calls.map((call) => [call.method, call.url.href, call.headers])).toEqual([['POST', 'https://oauth2.googleapis.com/token', { 'Content-Type': 'application/x-www-form-urlencoded' }]]);
			expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' });
		})
	);
});

test('a refresh without a configured client sends nothing', async () => {
	const calls = stubFetch(() => Response.json({ access_token: 't' }));
	const unset = fc.constantFrom(undefined, '');
	await fc.assert(
		fc.asyncProperty(unset, fc.constantFrom('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'), async (value, name) => {
			mocks.env.GOOGLE_CLIENT_ID = 'id';
			mocks.env.GOOGLE_CLIENT_SECRET = 'secret';
			mocks.env[name] = value;
			await expect(refreshAccessToken('refresh')).rejects.toThrow('GOOGLE_CLIENT_ID');
		}),
		{ numRuns: 100 }
	);
	expect(calls).toEqual([]);
});

test('only an invalid_grant refusal of the refresh is an expired grant; every other bad answer is a plain error', async () => {
	const bodyArb = fc.constantFrom('{"error":"invalid_grant"}', '{"error":"invalid_client"}', '["invalid_grant"]', 'invalid_grant', 'null', '', '{}', '{"access_token":""}', '{"access_token":7}', '[]');
	await fc.assert(
		fc.asyncProperty(bodyArb, fc.constantFrom(200, 400, 401, 403, 404), async (body, status) => {
			stubFetch(() => new Response(body, { status }));
			const error = await settled(refreshAccessToken('refresh'));
			expect(error!.message).toContain('token refresh');
			expect(error!.name).toBe(body === '{"error":"invalid_grant"}' && (status === 400 || status === 401) ? 'GoogleGrantExpiredError' : 'Error');
		}),
		{ numRuns: 200 }
	);
});

test('a handle resolves to the single channel YouTube names for it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string({ unit: 'grapheme' }), tokenArb, async (handle, id) => {
			const calls = stubFetch(() => Response.json({ items: [{ id }] }));
			await expect(resolveHandleChannelId(handle, 'token')).resolves.toBe(id);
			expect(calls.map((call) => [call.url.pathname, Object.fromEntries(call.url.searchParams)])).toEqual([['/youtube/v3/channels', { part: 'id', forHandle: handle }]]);
		})
	);
});

test('a handle answer with no channel says so, and an ambiguous or malformed one is another error', async () => {
	const payloadArb = fc.constantFrom<unknown>(
		{ items: [] }, {}, null, [], { items: null }, { items: 0 }, { items: {} }, { items: [null] }, { items: [{}] }, { items: [{ id: '' }] }, { items: [{ id: ' ' }] }, { items: [{ id: ' a' }] }, { items: [{ id: 'a ' }] }, { items: [{ id: 1 }] }, { items: [{ id: 'a' }, { id: 'b' }] }
	);
	await fc.assert(
		fc.asyncProperty(payloadArb, async (payload) => {
			stubFetch(() => Response.json(payload));
			const error = await settled(resolveHandleChannelId('handle', 'token'));
			expect(error).toBeInstanceOf(Error);
			const none = JSON.stringify(payload) === '{"items":[]}';
			expect(error instanceof HandleNotFoundError).toBe(none);
		}),
		{ numRuns: 100 }
	);
});
