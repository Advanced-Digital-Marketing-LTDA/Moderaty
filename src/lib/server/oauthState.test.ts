import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { cookieSecure, OAUTH_STATE_COOKIE, readPendingStates, storePendingStates } from './oauthState';
import { makeCookies } from './testcookies';
// Side-effect import: configures fast-check numRuns globally (FC_NUM_RUNS).
import './testarbitraries';

const failure = (message: string) => expect.objectContaining({ status: 500, body: { message, status: 500 } });

test('auth cookies are Secure exactly when the app is served over https, and production refuses anything else', () => {
	fc.assert(
		fc.property(
			fc.record({
				appUrl: fc.oneof(
					{ arbitrary: fc.constantFrom(undefined, ''), weight: 1 },
					{ arbitrary: fc.tuple(fc.constantFrom('https://', 'http://'), fc.domain()).map((parts) => parts.join('')), weight: 4 }
				),
				context: fc.constantFrom(undefined, 'production', 'deploy-preview', 'dev'),
				nodeEnv: fc.constantFrom(undefined, 'production', 'development', 'test'),
				states: fc.array(fc.string(), { maxLength: 8 })
			}),
			({ appUrl, context, nodeEnv, states }) => {
				Object.assign(mocks.env, { APP_URL: appUrl, CONTEXT: context, NODE_ENV: nodeEnv });
				const cookies = makeCookies();
				const https = appUrl?.startsWith('https://') === true;
				const production = context === 'production' || nodeEnv === 'production';
				const refusal = !appUrl
					? 'APP_URL is not configured'
					: !https && production
						? 'APP_URL must be https in the production deployment'
						: null;

				if (refusal) expect(() => cookieSecure()).toThrowError(failure(refusal));
				else expect(cookieSecure()).toBe(https);

				if (states.length === 0) {
					// Nothing pending: the cookie goes, whatever the configuration says.
					storePendingStates(cookies as never, states);
					expect(cookies.deleteCalls).toEqual([{ name: OAUTH_STATE_COOKIE, opts: { path: '/' } }]);
					expect(cookies.setCalls).toEqual([]);
				} else if (refusal) {
					expect(() => storePendingStates(cookies as never, states)).toThrowError(failure(refusal));
					expect(cookies.setCalls).toEqual([]);
				} else {
					storePendingStates(cookies as never, states);
					expect(cookies.setCalls).toEqual([
						{
							name: OAUTH_STATE_COOKIE,
							value: JSON.stringify(states.slice(-5)),
							opts: { path: '/', httpOnly: true, sameSite: 'lax', secure: https, maxAge: 600 }
						}
					]);
				}
			}
		),
		{ numRuns: 300 }
	);
});

test('only the strings of a stored list are pending; anything else in the cookie is no states at all', () => {
	const entry = fc.oneof(fc.string(), fc.jsonValue());
	fc.assert(
		fc.property(
			fc.oneof(
				fc.constant(undefined),
				fc.string(),
				fc.jsonValue().map((value) => JSON.stringify(value)),
				fc.array(entry).map((value) => JSON.stringify(value))
			),
			(raw) => {
				const cookies = makeCookies();
				if (raw !== undefined) cookies.set(OAUTH_STATE_COOKIE, raw, {});
				let stored: unknown;
				try {
					stored = JSON.parse(raw ?? '');
				} catch {
					stored = null;
				}
				expect(readPendingStates(cookies as never)).toEqual(
					Array.isArray(stored) ? stored.filter((value) => typeof value === 'string') : []
				);
			}
		)
	);
});
