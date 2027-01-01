import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { exchangeGoogleCode, revokeGoogleToken } from './google';
import { DeadlineExceededError } from './http';
import './testarbitraries';

const PREFIX = 'google login token exchange';
const USER_ERROR = 'sign-in failed';
const ENV_KEYS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'APP_URL'] as const;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Fresh environment and fetch for one generated case. */
function fresh(reply: () => Promise<Response>) {
	vi.restoreAllMocks();
	Object.assign(mocks.env, { GOOGLE_CLIENT_ID: 'client-id', GOOGLE_CLIENT_SECRET: 'client-secret', APP_URL: 'http://localhost:5173' });
	const fetch = vi.fn(async (_url: string, _init: RequestInit) => reply());
	vi.stubGlobal('fetch', fetch);
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	const timeout = vi.spyOn(AbortSignal, 'timeout');
	return { fetch, error, timeout };
}

const form = (init: RequestInit) => Object.fromEntries(init.body as URLSearchParams);
const word = fc.stringMatching(/^[A-Za-z0-9_-]{1,20}$/);
const exchange = (code: string, path = '/cb') => exchangeGoogleCode(code, path, PREFIX, USER_ERROR).catch((thrown: unknown) => thrown);

test('a missing setting stops the code exchange before Google is asked', async () => {
	await fc.assert(
		fc.asyncProperty(fc.subarray([...ENV_KEYS], { minLength: 1 }), fc.constantFrom(undefined, ''), word, async (missing, empty, code) => {
			const { fetch } = fresh(async () => new Response('{}'));
			for (const key of missing) mocks.env[key] = empty;

			expect(await exchange(code)).toMatchObject({ status: 500, body: { message: `${missing[0]} is not configured` } });
			expect(fetch).not.toHaveBeenCalled();
		})
	);
});

const fieldArb = fc.oneof(word, fc.constant(''), fc.integer(), fc.constant(undefined));
const bodyArb = fc.oneof(
	fc.record({ access_token: fieldArb, refresh_token: fieldArb, error: fieldArb, error_description: fieldArb }).map((body) => JSON.stringify(body)),
	fc.constantFrom('null', '"text"', '123', 'proxy error page', '{')
);

test('the code is exchanged once; only a good reply with an access token yields tokens, and no log carries the body', async () => {
	await fc.assert(
		fc.asyncProperty(word, word, fc.constantFrom(200, 201, 400, 401, 503), bodyArb, async (code, path, status, body) => {
			const { fetch, error, timeout } = fresh(async () => new Response(body, { status }));

			const outcome = await exchange(code, `/${path}`);

			expect(fetch).toHaveBeenCalledTimes(1);
			const [url, init] = fetch.mock.calls[0];
			expect(url).toBe('https://oauth2.googleapis.com/token');
			expect(init.method).toBe('POST');
			expect(init.headers).toEqual({ 'Content-Type': 'application/x-www-form-urlencoded' });
			expect(form(init)).toEqual({ code, client_id: 'client-id', client_secret: 'client-secret', redirect_uri: `http://localhost:5173/${path}`, grant_type: 'authorization_code' });
			expect(timeout).toHaveBeenCalledWith(10_000);

			let parsed: Record<string, unknown> | undefined;
			let valid = true;
			try {
				const value: unknown = JSON.parse(body);
				if (typeof value === 'object' && value !== null) parsed = value as Record<string, unknown>;
			} catch {
				valid = false;
			}
			const text = (field: unknown) => (typeof field === 'string' && field ? field : undefined);
			if (status >= 400) {
				const named = typeof parsed?.error === 'string';
				const description = typeof parsed?.error_description === 'string' ? `: ${parsed.error_description}` : '';
				expect(outcome).toMatchObject({ status: 502, body: { message: USER_ERROR } });
				expect(error.mock.calls).toEqual([[`${PREFIX} failed: ${status} ${named ? `${parsed!.error}${description}` : 'no error detail'}`]]);
			} else if (text(parsed?.access_token) === undefined) {
				expect(outcome).toMatchObject({ status: 502, body: { message: 'invalid response from Google — please retry' } });
				const what = !valid ? 'returned invalid JSON' : parsed === undefined ? 'returned a non-object body' : 'returned 200 without an access_token';
				expect(error.mock.calls).toEqual([[`${PREFIX} ${what}`]]);
			} else {
				expect(outcome).toEqual({ accessToken: parsed!.access_token, refreshToken: text(parsed!.refresh_token) });
				expect(error).not.toHaveBeenCalled();
			}
		})
	);
});

test('revoking posts the token once and fails unless Google accepts it, within the time left', async () => {
	await fc.assert(
		fc.asyncProperty(
			word,
			word,
			fc.constantFrom(200, 204, 400, 503, 'network'),
			fc.option(fc.integer({ min: -5_000, max: 20_000 }), { nil: undefined }),
			async (token, account, reply, left) => {
				const { fetch, error, timeout } = fresh(async () => {
					if (typeof reply === 'string') throw new TypeError('connection reset');
					return new Response(null, { status: reply });
				});
				vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

				const outcome = await revokeGoogleToken(token, account, left === undefined ? undefined : 1_000_000 + left).then(() => 'revoked', (thrown: Error) => thrown);

				if (left !== undefined && left <= 0) {
					expect(outcome).toBeInstanceOf(DeadlineExceededError);
					expect(fetch).not.toHaveBeenCalled();
				} else {
					const [url, init] = fetch.mock.calls[0];
					expect(url).toBe('https://oauth2.googleapis.com/revoke');
					expect(form(init)).toEqual({ token });
					expect(timeout).toHaveBeenCalledWith(Math.min(10_000, left ?? 10_000));
					if (reply === 200 || reply === 204) {
						expect(outcome).toBe('revoked');
					} else {
						expect(outcome).toEqual(new Error('Google token revocation failed'));
						expect(error.mock.calls).toEqual([[reply === 'network' ? `${account} revocation request failed: connection reset` : `${account} revocation failed: ${reply} no error detail`]]);
					}
				}
			}
		)
	);
});
