import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { makeCookiesWithState } from '$lib/server/testcookies';
import { consents, sessions, users } from '$lib/server/db/schema';
import { LEGAL_VERSION, PENDING_CONSENT_COOKIE, readPendingConsent } from '$lib/server/legal';
import { readPendingStates } from '$lib/server/oauthState';
import { SESSION_COOKIE } from '$lib/server/session';
import { GET as startLogin } from './+server';
import { GET as loginCallback } from './callback/+server';

const TABLES = ['consents', 'sessions', 'users'];
setupTestDb(TABLES);

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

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

function callbackUrl(appUrl: string, params: { state: string | null; code: string | null }) {
	const url = new URL('/api/auth/google/login/callback', appUrl);
	for (const [name, value] of Object.entries(params)) {
		if (value !== null) url.searchParams.set(name, value);
	}
	return url;
}

type Reply = () => Response;

const ok = (body: unknown): Reply => () => new Response(JSON.stringify(body), { status: 200 });

function stubGoogle(token: Reply, userinfo: Reply) {
	const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		void init;
		if (String(input) === TOKEN_URL) return token();
		if (String(input) === USERINFO_URL) return userinfo();
		throw new Error(`unexpected fetch: ${input}`);
	});
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

const userRows = () => testDb().db.select().from(users).all();
const sessionRows = () => testDb().db.select().from(sessions).all();

test('starting sign-in sends the browser to Google with a fresh state that joins the pending ones', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				clientId: fc.option(textArb, { nil: undefined }),
				appUrl: fc.option(appUrlArb, { nil: undefined }),
				pending: pendingArb
			}),
			async ({ clientId, appUrl, pending }) => {
				configure(appUrl, clientId);
				const cookies = makeCookiesWithState(...pending);
				const seeded = cookies.setCalls.length;
				const start = () => outcome(() => startLogin({ cookies } as never));
				const result = await start();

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
					redirect_uri: `${appUrl}/api/auth/google/login/callback`,
					response_type: 'code',
					scope: 'openid email profile',
					state
				});
				expect(state).toMatch(/^[0-9a-f]{32}$/);
				expect(readPendingStates(cookies as never)).toEqual([...pending, state].slice(-5));

				const secondTab = new URL((await start()).location!).searchParams.get('state');
				expect(secondTab).not.toBe(state);
				expect(readPendingStates(cookies as never)).toEqual([...pending, state, secondTab].slice(-5));
			}
		)
	);
});

test('a callback without a pending state and a code is refused before Google is asked', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc
				.record({
					appUrl: appUrlArb,
					pending: pendingArb,
					pick: fc.nat(),
					stateKind: fc.constantFrom('absent', 'unknown', 'pending'),
					unknown: textArb,
					code: fc.option(fc.string(), { nil: null })
				})
				.map((raw) => ({
					...raw,
					state:
						raw.stateKind === 'absent'
							? null
							: raw.stateKind === 'pending' && raw.pending.length > 0
								? raw.pending[raw.pick % raw.pending.length]
								: raw.unknown
				}))
				.filter(({ state, code, pending }) => !state || !pending.includes(state) || !code),
			async ({ appUrl, pending, state, code }) => {
				configure(appUrl, 'client-id');
				const fetchMock = stubGoogle(ok({ access_token: 'token' }), ok({ sub: 'sub' }));
				const cookies = makeCookiesWithState(...pending);
				const seeded = cookies.setCalls.length;

				const result = await outcome(() =>
					loginCallback({ url: callbackUrl(appUrl, { state, code }), cookies } as never)
				);

				expect(result).toMatchObject({
					status: 400,
					body: { message: state && pending.includes(state) ? 'missing code' : 'bad state' }
				});
				expect(fetchMock).not.toHaveBeenCalled();
				expect(cookies.setCalls).toHaveLength(seeded);
				expect(cookies.deleteCalls).toEqual([]);
			}
		)
	);
});

test('any bad answer from Google signs nobody in, leaks nothing and leaves the callback retryable', async () => {
	const body = (text: string, status = 200): Reply => () => new Response(text, { status });
	const network: Reply = () => {
		throw new TypeError('socket hang up');
	};
	const errorStatus = fc.integer({ min: 400, max: 599 });
	const notJson = fc.string({ unit: 'grapheme-ascii' }).map((text) => `<html>${text}`);
	const nonObject = fc.oneof(fc.constant(null), fc.integer(), fc.string(), fc.boolean()).map((value) => JSON.stringify(value));
	const noToken = fc
		.oneof(fc.constant(undefined), fc.constant(''), fc.integer(), fc.boolean())
		.map((access_token) => JSON.stringify({ access_token }));
	const badSub = fc
		.oneof(fc.constant(undefined), fc.constant(''), fc.integer({ min: 1 }), fc.constant(true), fc.constant(null))
		.map((sub) => JSON.stringify({ sub, email: 'one@example.com' }));
	const from = <T extends 'token' | 'userinfo'>(at: T, ...replies: fc.Arbitrary<Reply>[]) =>
		replies.map((reply) => fc.record({ at: fc.constant(at), reply }));
	const failureArb = fc.oneof(
		...from(
			'token',
			fc.constant(network),
			fc.tuple(errorStatus, secretArb).map(([status, secret]) =>
				body(JSON.stringify({ error: 'invalid_grant', access_token: secret }), status)
			),
			errorStatus.map((status) => body('<html>bad gateway', status)),
			fc.oneof(notJson, nonObject, noToken).map((text) => body(text))
		),
		...from(
			'userinfo',
			fc.constant(network),
			// A refused lookup is not trusted even when its body looks like a person.
			errorStatus.map((status) => body(JSON.stringify({ sub: 'sub', email: 'one@example.com' }), status)),
			notJson.map((text) => body(text)),
			nonObject.map((text) => body(text)),
			badSub.map((text) => body(text))
		)
	);

	await fc.assert(
		fc.asyncProperty(
			fc.record({ appUrl: appUrlArb, state: textArb, failure: failureArb, accessToken: secretArb, code: secretArb }),
			async ({ appUrl, state, failure, accessToken, code }) => {
				configure(appUrl, 'client-id');
				await wipeTables(TABLES);
				const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
				logged.mockClear();
				const tokens = ok({ access_token: accessToken });
				const identity = ok({ sub: 'sub' });
				stubGoogle(
					failure.at === 'token' ? failure.reply : tokens,
					failure.at === 'userinfo' ? failure.reply : identity
				);
				const cookies = makeCookiesWithState(state);
				const seeded = cookies.setCalls.length;
				const run = () =>
					outcome(() => loginCallback({ url: callbackUrl(appUrl, { state, code }), cookies } as never));

				const result = await run();

				expect(result.status).toBe(502);
				expect(logged).toHaveBeenCalled();
				const said = [result.body?.message, ...logged.mock.calls.map((call) => call.join(' '))].join('\n');
				expect(said).not.toContain('secret-');
				expect(await sessionRows()).toEqual([]);
				expect(cookies.setCalls).toHaveLength(seeded);
				expect(cookies.deleteCalls).toEqual([]);

				// The same state still works once Google answers properly.
				stubGoogle(tokens, identity);
				expect(await run()).toMatchObject({ status: 302 });
			}
		)
	);
});

test('a verified identity gets a session only with current consent, and consumes only its own state', async () => {
	const claimArb = fc.oneof(fc.constant(undefined), fc.constant(''), fc.integer(), textArb);
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				appUrl: appUrlArb,
				sub: fc.uuid(),
				email: claimArb,
				name: claimArb,
				account: fc.constantFrom('none', 'deleted', 'unconsented', 'stale', 'current'),
				staleVersion: textArb.filter((version) => version !== LEGAL_VERSION),
				pending: fc.uniqueArray(textArb, { minLength: 1, maxLength: 5 }),
				pick: fc.nat(),
				accessToken: secretArb,
				code: textArb
			}),
			async ({ appUrl, sub, email, name, account, staleVersion, pending, pick, accessToken, code }) => {
				configure(appUrl, 'client-id');
				await wipeTables(TABLES);
				const { db } = testDb();
				await db.insert(users).values({ id: 'other', googleSub: 'other', email: 'other@example.com', displayName: 'Other' });
				await db
					.insert(consents)
					.values({ userId: 'other', docVersion: LEGAL_VERSION, checkboxText: 'text', ip: 'ip', userAgent: 'agent' });
				if (account !== 'none') {
					const googleSub = account === 'deleted' ? 'deleted:user' : sub;
					await db.insert(users).values({ id: 'user', googleSub, email: 'u@example.com', displayName: 'U' });
					if (account === 'stale' || account === 'current') {
						const docVersion = account === 'current' ? LEGAL_VERSION : staleVersion;
						await db
							.insert(consents)
							.values({ userId: 'user', docVersion, checkboxText: 'text', ip: 'ip', userAgent: 'agent' });
					}
				}
				const before = await userRows();
				const fetchMock = stubGoogle(ok({ access_token: accessToken }), ok({ sub, email, name }));
				const state = pending[pick % pending.length];
				const cookies = makeCookiesWithState(...pending);

				const result = await outcome(() =>
					loginCallback({ url: callbackUrl(appUrl, { state, code }), cookies } as never)
				);

				const [tokenCall, userinfoCall] = fetchMock.mock.calls;
				expect(Object.fromEntries(new URLSearchParams(String(tokenCall[1]?.body)))).toEqual({
					code,
					client_id: 'client-id',
					client_secret: 'client-secret',
					redirect_uri: `${appUrl}/api/auth/google/login/callback`,
					grant_type: 'authorization_code'
				});
				expect(userinfoCall[1]?.headers).toEqual({ Authorization: `Bearer ${accessToken}` });
				expect(result.status).toBe(302);
				expect(await userRows()).toEqual(before);
				expect(readPendingStates(cookies as never)).toEqual(pending.filter((other) => other !== state));

				const created = await sessionRows();
				if (account === 'current') {
					expect(result.location).toBe('/dashboard');
					expect(created).toMatchObject([{ userId: 'user' }]);
					expect(cookies.setCalls.find((call) => call.name === SESSION_COOKIE)).toEqual({
						name: SESSION_COOKIE,
						value: created[0].id,
						opts: {
							path: '/',
							httpOnly: true,
							sameSite: 'lax',
							secure: appUrl.startsWith('https'),
							expires: new Date(created[0].expiresAt)
						}
					});
					expect(cookies.get(PENDING_CONSENT_COOKIE)).toBeUndefined();
					return;
				}
				expect(result.location).toBe(`/consent?state=${encodeURIComponent(state)}`);
				expect(created).toEqual([]);
				expect(cookies.get(SESSION_COOKIE)).toBeUndefined();
				const address = typeof email === 'string' && email ? email : `${sub}@accounts.google.com`;
				expect(readPendingConsent(cookies as never, state)).toEqual(
					account === 'stale' || account === 'unconsented'
						? { kind: 'existing', userId: 'user' }
						: {
								kind: 'new',
								sub,
								email: address,
								displayName: typeof name === 'string' && name ? name : address
							}
				);
			}
		)
	);
});
