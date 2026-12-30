import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { makeCookiesWithState } from '$lib/server/testcookies';
import { TEST_OWNER } from '$lib/server/testuser';
import { channels } from '$lib/server/db/schema';
import { createChannelState, decodeChannelState } from '$lib/server/channelConnect';
import { readPendingStates } from '$lib/server/oauthState';
import { GET as startAuth } from './+server';
import { GET as authCallback } from './callback/+server';

setupTestDb(['channels']);

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const appUrlArb = fc.constantFrom('http://localhost:5173', 'https://moderaty.example', 'https://staging.moderaty.example');
const textArb = fc.string({ minLength: 1, maxLength: 20 });
const pendingArb = fc.uniqueArray(textArb, { maxLength: 5 });
const secretArb = fc.stringMatching(/^secret-[a-z0-9]{12}$/);

function configure(appUrl: string | undefined, clientId: string | undefined) {
	Object.assign(mocks.env, {
		GOOGLE_CLIENT_ID: clientId,
		GOOGLE_CLIENT_SECRET: 'client-secret',
		APP_URL: appUrl,
		ENCRYPTION_KEY: 'test-encryption-key'
	});
}

type Outcome = { status: number; location?: string; body?: { message: string } };

/** Both routes end by throwing: a redirect on success, an HTTP error otherwise. */
async function outcome(run: () => unknown): Promise<Outcome> {
	try {
		await run();
	} catch (thrown) {
		return thrown as Outcome;
	}
	throw new Error('the route neither redirected nor failed');
}

function callbackUrl(params: { state: string | null; code: string | null }) {
	const url = new URL('http://localhost:5173/api/auth/google/callback');
	for (const [name, value] of Object.entries(params)) {
		if (value !== null) url.searchParams.set(name, value);
	}
	return url;
}

const channelRows = () => testDb().db.select().from(channels).all();

test('starting a connection asks Google for offline YouTube access, with a state that names its starter', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				clientId: fc.option(textArb, { nil: undefined }),
				appUrl: fc.option(appUrlArb, { nil: undefined }),
				userId: fc.option(fc.uuid(), { nil: null }),
				pending: pendingArb
			}),
			async ({ clientId, appUrl, userId, pending }) => {
				configure(appUrl, clientId);
				const cookies = makeCookiesWithState(...pending);
				const seeded = cookies.setCalls.length;
				const locals = { user: userId ? { ...TEST_OWNER, id: userId } : null };

				const result = await outcome(() => startAuth({ cookies, locals } as never));

				const missing = !clientId ? 'GOOGLE_CLIENT_ID' : !appUrl ? 'APP_URL' : null;
				if (missing) {
					expect(result).toMatchObject({ status: 500, body: { message: `${missing} is not configured` } });
					expect(cookies.setCalls).toHaveLength(seeded);
					return;
				}
				expect(result.status).toBe(302);
				const target = new URL(result.location!);
				expect(target.origin + target.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
				const state = target.searchParams.get('state')!;
				expect(Object.fromEntries(target.searchParams)).toEqual({
					client_id: clientId,
					redirect_uri: `${appUrl}/api/auth/google/callback`,
					response_type: 'code',
					scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
					access_type: 'offline',
					prompt: 'consent select_account',
					state
				});
				expect(decodeChannelState(state)).toEqual(userId ? { userId } : null);
				expect(readPendingStates(cookies as never)).toEqual([...pending, state].slice(-5));
			}
		)
	);
});

test('a callback is exchanged only for an admin finishing the connection they started', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				userId: fc.uuid(),
				role: fc.constantFrom(null, 'member', 'admin', 'owner'),
				kind: fc.constantFrom('absent', 'forged', 'mine', 'theirs', 'signin', 'expired'),
				parked: fc.boolean(),
				forged: textArb,
				minutes: fc.integer({ min: 0, max: 30 }),
				code: fc.option(fc.string({ maxLength: 12 }), { nil: null }),
				pending: fc.uniqueArray(textArb, { maxLength: 3 })
			}),
			async ({ userId, role, kind, parked, forged, minutes, code, pending }) => {
				configure('http://localhost:5173', 'client-id');
				vi.useFakeTimers({ toFake: ['Date'] });
				const now = Date.now();
				if (kind === 'expired') vi.setSystemTime(now - (11 + minutes) * 60_000);
				const state =
					kind === 'absent'
						? null
						: kind === 'forged'
							? forged
							: kind === 'signin'
								? 'f'.repeat(32)
								: createChannelState(kind === 'theirs' ? `not-${userId}` : userId);
				vi.setSystemTime(now);
				const inCookie = kind === 'forged' ? [] : state && parked ? [...pending, state] : pending;
				const cookies = makeCookiesWithState(...inCookie);
				const seeded = cookies.setCalls.length;
				const fetchMock = vi.fn(async () => {
					throw new TypeError('offline');
				});
				vi.stubGlobal('fetch', fetchMock);
				vi.spyOn(console, 'error').mockImplementation(() => {});
				const locals = { user: role ? { ...TEST_OWNER, id: userId, orgRole: role } : null };

				const result = await outcome(() =>
					authCallback({ url: callbackUrl({ state, code }), cookies, locals } as never)
				);

				const status = !role ? 401 : role === 'member' ? 403 : kind !== 'mine' || !code ? 400 : 502;
				expect(result.status).toBe(status);
				expect(fetchMock.mock.calls.length > 0).toBe(status === 502);
				expect(cookies.setCalls).toHaveLength(seeded);
				expect(cookies.deleteCalls).toEqual([]);
				expect(await channelRows()).toEqual([]);
			}
		),
		{ numRuns: 300 }
	);
});

test('a failed exchange or channel lookup writes nothing, leaks nothing and leaves the state usable', async () => {
	const body = (text: string, status = 200) => () => new Response(text, { status });
	const network = (): Response => {
		throw new TypeError('socket hang up');
	};
	const notJson = fc.string({ unit: 'grapheme-ascii' }).map((text) => `<html>${text}`);
	const primitive = fc.oneof(fc.constant(null), fc.integer(), fc.string(), fc.boolean()).map((value) => JSON.stringify(value));
	const failureArb = fc.oneof(
		fc.record({
			at: fc.constant('token' as const),
			status: fc.constant(502),
			reply: fc.oneof(
				fc.constant(network),
				fc.tuple(fc.integer({ min: 400, max: 599 }), secretArb).map(([status, secret]) =>
					body(JSON.stringify({ error: 'invalid_grant', access_token: secret }), status)
				),
				fc.oneof(
					notJson,
					primitive,
					fc.constantFrom(undefined, '', 7).map((access_token) => JSON.stringify({ access_token }))
				).map((text) => body(text))
			)
		}),
		// Google answers 200 but keeps the grant to itself: the person must reconnect.
		fc.record({
			at: fc.constant('token' as const),
			status: fc.constant(400),
			reply: fc
				.tuple(secretArb, fc.constantFrom(undefined, '', 7))
				.map(([access_token, refresh_token]) => body(JSON.stringify({ access_token, refresh_token })))
		}),
		fc.record({
			at: fc.constant('channels' as const),
			status: fc.constant(502),
			reply: fc.oneof(
				// A refused lookup is not trusted even when its body lists a channel.
				// Only statuses that are not retried, so a run costs no back-off.
				fc.tuple(fc.constantFrom(400, 401, 403, 404), secretArb).map(([status, secret]) =>
					body(JSON.stringify({ items: [{ id: 'UC1' }], error: secret }), status)
				),
				fc.oneof(
					notJson,
					primitive,
					fc.oneof(fc.constant(null), fc.integer(), fc.string(), fc.boolean(), fc.object()).map((items) =>
						JSON.stringify({ items: Array.isArray(items) ? {} : items })
					)
				).map((text) => body(text))
			)
		})
	);

	await fc.assert(
		fc.asyncProperty(
			fc.record({ failure: failureArb, accessToken: secretArb, refreshToken: secretArb }),
			async ({ failure, accessToken, refreshToken }) => {
				configure('http://localhost:5173', 'client-id');
				await wipeTables(['channels']);
				const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
				logged.mockClear();
				const tokens = body(JSON.stringify({ access_token: accessToken, refresh_token: refreshToken }));
				const listing = body(JSON.stringify({ items: [{ id: 'UC1', snippet: { title: 'One' } }] }));
				let lookups = 0;
				const stub = (token: () => Response, list: () => Response) =>
					vi.stubGlobal(
						'fetch',
						vi.fn(async (input: RequestInfo | URL) => {
							if (String(input) === 'https://oauth2.googleapis.com/token') return token();
							lookups++;
							return list();
						})
					);
				stub(failure.at === 'token' ? failure.reply : tokens, failure.at === 'channels' ? failure.reply : listing);
				const state = createChannelState(TEST_OWNER.id);
				const cookies = makeCookiesWithState(state);
				const seeded = cookies.setCalls.length;
				const run = () =>
					outcome(() =>
						authCallback({
							url: callbackUrl({ state, code: 'code' }),
							cookies,
							locals: { user: TEST_OWNER }
						} as never)
					);

				const result = await run();

				expect(result.status).toBe(failure.status);
				expect(lookups).toBe(failure.at === 'channels' ? 1 : 0);
				const said = [result.body?.message, ...logged.mock.calls.map((call) => call.join(' '))].join('\n');
				expect(said).not.toContain('secret-');
				if (failure.status === 502) expect(logged).toHaveBeenCalled();
				expect(await channelRows()).toEqual([]);
				expect(cookies.setCalls).toHaveLength(seeded);
				expect(cookies.deleteCalls).toEqual([]);

				stub(tokens, listing);
				expect(await run()).toMatchObject({ status: 302, location: '/dashboard' });
				expect(await channelRows()).toMatchObject([{ id: 'UC1', userId: TEST_OWNER.id }]);
			}
		)
	);
});
