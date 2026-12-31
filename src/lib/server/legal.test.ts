import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { decrypt, encrypt } from './crypto';
import {
	PENDING_CONSENT_COOKIE,
	clearPendingConsent,
	parkPendingConsent,
	readPendingConsent,
	type PendingConsent
} from './legal';
import { makeCookies } from './testcookies';

const TTL_MS = 10 * 60 * 1000;

afterEach(() => {
	vi.useRealTimers();
});

const textArb = fc.string({ minLength: 1, maxLength: 12 });
const payloadArb: fc.Arbitrary<PendingConsent> = fc.oneof(
	fc.record({ kind: fc.constant('new' as const), sub: textArb, email: textArb, displayName: textArb }),
	fc.record({ kind: fc.constant('existing' as const), userId: textArb })
);
const STATES = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const stateArb = fc.constantFrom(...STATES);

function configure(appUrl: string) {
	Object.assign(mocks.env, { APP_URL: appUrl, ENCRYPTION_KEY: 'test-encryption-key' });
}

test('each flow reads back its own identity until it is cleared, expires or is pushed out by five newer ones', () => {
	// Parking dominates, so more than five unexpired flows pile up.
	const opArb = fc.oneof(
		{ arbitrary: fc.record({ op: fc.constant('park' as const), state: stateArb, payload: payloadArb }), weight: 8 },
		{ arbitrary: fc.record({ op: fc.constant('clear' as const), state: stateArb }), weight: 1 },
		{ arbitrary: fc.record({ op: fc.constant('wait' as const), ms: fc.constantFrom(1, TTL_MS / 2, TTL_MS - 1, TTL_MS, TTL_MS + 1) }), weight: 1 }
	);
	fc.assert(
		fc.property(
			fc.constantFrom('https://moderaty.example', 'http://localhost:5173'),
			fc.array(opArb, { maxLength: 24, size: 'max' }),
			(appUrl, ops) => {
				configure(appUrl);
				vi.useFakeTimers({ toFake: ['Date'] });
				let now = 1_800_000_000_000;
				vi.setSystemTime(now);
				const cookies = makeCookies();
				let parked: { state: string; ts: number; payload: PendingConsent }[] = [];

				for (const step of ops) {
					const written = cookies.setCalls.length;
					if (step.op === 'wait') {
						now += step.ms;
						vi.setSystemTime(now);
					} else if (step.op === 'park') {
						parkPendingConsent(cookies as never, step.state, step.payload);
						parked = parked.filter((entry) => entry.state !== step.state && now - entry.ts <= TTL_MS);
						parked = [...parked, { state: step.state, ts: now, payload: step.payload }].slice(-5);
					} else {
						clearPendingConsent(cookies as never, step.state);
						parked = parked.filter((entry) => entry.state !== step.state);
					}

					for (const call of cookies.setCalls.slice(written)) {
						expect(call.name).toBe(PENDING_CONSENT_COOKIE);
						expect(call.opts).toEqual({
							path: '/',
							httpOnly: true,
							sameSite: 'lax',
							secure: appUrl.startsWith('https'),
							maxAge: TTL_MS / 1000
						});
						// Encrypted: what travels to the browser is not the readable entries.
						expect(() => JSON.parse(call.value)).toThrow();
					}
					expect(cookies.get(PENDING_CONSENT_COOKIE) === undefined).toBe(parked.length === 0);
					for (const state of STATES) {
						const entry = parked.find((candidate) => candidate.state === state);
						expect(readPendingConsent(cookies as never, state)).toEqual(
							entry && now - entry.ts <= TTL_MS ? entry.payload : null
						);
					}
				}
				for (const call of cookies.deleteCalls) {
					expect(call).toEqual({ name: PENDING_CONSENT_COOKIE, opts: { path: '/' } });
				}
			}
		),
		{ numRuns: 1000 }
	);
});

test('only a well-formed, unexpired entry is ever read as an identity', () => {
	// A good entry with up to two faults in it, so every single fault is met often.
	const faultArb = fc.record({
		field: fc.constantFrom('state', 'ts', 'kind', 'userId', 'sub', 'email', 'displayName'),
		value: fc.constantFrom('', 0, 7, true, 'soon', 'admin', undefined)
	});
	const entryArb = fc.oneof(
		{
			arbitrary: fc.record({
				age: fc.oneof(fc.integer({ min: 0, max: TTL_MS }), fc.constant(TTL_MS + 1)),
				kind: fc.constantFrom('new', 'existing'),
				userId: textArb,
				sub: textArb,
				email: textArb,
				displayName: textArb,
				faults: fc.array(faultArb, { maxLength: 2 })
			}),
			weight: 9
		},
		{ arbitrary: fc.constantFrom(null, 7, 'a'), weight: 1 }
	);
	const cookieArb = fc.oneof(
		{ arbitrary: fc.array(entryArb, { maxLength: 2 }).map((entries) => ({ entries: entries as unknown })), weight: 8 },
		{ arbitrary: fc.jsonValue().map((entries) => ({ entries })), weight: 1 },
		{ arbitrary: textArb.map((raw) => ({ raw })), weight: 1 }
	);
	fc.assert(
		fc.property(cookieArb, (cookie) => {
			configure('https://moderaty.example');
			vi.useFakeTimers({ toFake: ['Date'] });
			const now = 1_800_000_000_000;
			vi.setSystemTime(now);
			const cookies = makeCookies();
			let stored: unknown = null;
			if ('raw' in cookie) {
				cookies.set(PENDING_CONSENT_COOKIE, cookie.raw, {});
			} else {
				const entries = Array.isArray(cookie.entries)
					? cookie.entries.map((entry) => {
							if (typeof entry !== 'object' || entry === null || !('faults' in entry)) return entry;
							const { age, faults, ...rest } = entry as { age: number; faults: { field: string; value: unknown }[] };
							const good = { state: 'a', ts: now - age, ...rest };
							return Object.assign(good, ...faults.map(({ field, value }) => ({ [field]: value })));
						})
					: cookie.entries;
				cookies.set(PENDING_CONSENT_COOKIE, encrypt(JSON.stringify(entries)), {});
				stored = JSON.parse(decrypt(cookies.get(PENDING_CONSENT_COOKIE)!));
			}

			const entry = (Array.isArray(stored) ? stored : []).find(
				(candidate) => (candidate as { state?: unknown } | null)?.state === 'a'
			) as Record<string, unknown> | undefined;
			const filled = (...names: string[]) => names.every((name) => typeof entry?.[name] === 'string' && entry[name] !== '');
			let expected: unknown = null;
			if (typeof entry?.ts === 'number' && now - entry.ts <= TTL_MS) {
				if (entry.kind === 'existing' && filled('userId')) expected = { kind: 'existing', userId: entry.userId };
				if (entry.kind === 'new' && filled('sub', 'email', 'displayName')) {
					expected = { kind: 'new', sub: entry.sub, email: entry.email, displayName: entry.displayName };
				}
			}
			expect(readPendingConsent(cookies as never, 'a')).toEqual(expected);
			if ('raw' in cookie) {
				// A tampered cookie is removed rather than rewritten.
				clearPendingConsent(cookies as never, 'a');
				expect(cookies.get(PENDING_CONSENT_COOKIE)).toBeUndefined();
			}
		}),
		{ numRuns: 5000 }
	);
});
