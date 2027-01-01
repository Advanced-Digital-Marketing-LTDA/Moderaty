import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import './testarbitraries';

const configuration = vi.hoisted(() => ({ env: {} as Record<string, string> }));
vi.mock('$env/dynamic/private', () => ({ get env() { return configuration.env; } }));

import { emitOperationalEvent } from './operationalEvents';

const SECRET = 'synthetic-private-value';
const CHANNELS = { info: 'info', warn: 'warn', error: 'error' } as const;
beforeEach(() => { for (const channel of Object.values(CHANNELS)) vi.spyOn(console, channel).mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

/** Emits one event and returns the single record it wrote and the log level it used. */
function emit(event: unknown) {
	for (const channel of Object.values(CHANNELS)) vi.mocked(console[channel]).mockClear();
	emitOperationalEvent(event as never);
	const written = Object.values(CHANNELS).flatMap((level) => vi.mocked(console[level]).mock.calls.map(([line]) => ({ level, line: line as string })));
	expect(written).toHaveLength(1);
	expect(written[0].line).not.toContain(SECRET);
	return { level: written[0].level, record: JSON.parse(written[0].line) };
}

const eventArb = fc.record({
	type: fc.constantFrom('migration_check_failed', 'session_lookup_failed', 'unexpected_server_error', 'request_disconnected', 'request_not_found'),
	severity: fc.constantFrom('info', 'warn', 'error'),
	category: fc.constantFrom('database', 'deployment', 'integrity', 'unexpected', 'client_disconnect', 'not_found', 'unknown'),
	route: fc.constantFrom('/', '/(app)/channels/[id]', '/api/cron', '/invite/[token]', '/contact/verify'),
	requestId: fc.uuid({ version: 4 })
});
const identityArb = fc.record({ environment: fc.constantFrom('development', 'test', 'staging', 'production'), release: fc.oneof(fc.stringMatching(/^[0-9a-f]{7,40}$/), fc.stringMatching(/^v?\d{1,4}\.\d{1,4}\.\d{1,4}$/)) });
const unsafeArb = fc.oneof(fc.constantFrom<unknown>(SECRET, undefined, null, 7, { toString: () => SECRET }), fc.string().map((text) => `${SECRET}${text}`));

test('an event is written once, at its own level, with exactly its reviewed fields', () => {
	fc.assert(
		fc.property(eventArb, identityArb, fc.boolean(), (event, { environment, release }, fallsBack) => {
			configuration.env = { MODERATY_RELEASE: release, ...(fallsBack ? { NODE_ENV: environment } : { MODERATY_ENVIRONMENT: environment, NODE_ENV: 'development' }) };
			expect(emit({ ...event, error: new Error(SECRET), url: `https://private.invalid/?secret=${SECRET}`, headers: { cookie: SECRET } })).toEqual({ level: event.severity, record: { version: 1, ...event, environment, release } });
		})
	);
});

test('a value that is not on the reviewed list is replaced, and the rest of the event still gets through', () => {
	const replaced = { type: 'unexpected_server_error', severity: 'error', category: 'unknown', route: null, requestId: null };
	const nearMissArb = fc.constantFrom(['route', `/channels/${SECRET}?email=a@b.invalid`], ['route', '/invite/abc'], ['requestId', '11111111-1111-1111-8111-111111111111'], ['requestId', `11111111-1111-4111-8111-111111111111${SECRET}`], ['requestId', `${SECRET}11111111-1111-4111-8111-111111111111`]);
	fc.assert(
		fc.property(eventArb, fc.oneof(fc.tuple(fc.constantFrom(...Object.keys(replaced)), unsafeArb), nearMissArb), (event, [field, value]) => {
			configuration.env = {};
			const expected = { ...event, [field as string]: replaced[field as keyof typeof replaced] };
			expect(emit({ ...event, [field as string]: value })).toEqual({ level: expected.severity, record: { version: 1, ...expected, environment: 'unknown', release: null } });
		}),
		{ numRuns: 200 }
	);
	fc.assert(
		fc.property(eventArb, fc.string(), fc.constantFrom('abcdef', `496565f${SECRET}`, `${SECRET}496565f`, '1.2', '1.2.3.4', `v1.2.3-${SECRET}`, 'a'.repeat(41), 'ABCDEF1'), (event, text, release) => {
			configuration.env = { MODERATY_ENVIRONMENT: SECRET + text, NODE_ENV: 'production', MODERATY_RELEASE: release };
			expect(emit(event).record).toMatchObject({ environment: 'unknown', release: null });
		})
	);
});

test('a value is read once, so it cannot change after it was checked', () => {
	fc.assert(
		fc.property(eventArb, identityArb, (event, { environment, release }) => {
			const once = <T extends object>(source: T) => {
				const seen = new Set<unknown>();
				return new Proxy(source, { get: (target, key) => (seen.has(key) ? SECRET : (seen.add(key), Reflect.get(target, key))) });
			};
			configuration.env = once({ MODERATY_ENVIRONMENT: environment, MODERATY_RELEASE: release });
			expect(emit(once(event)).record).toEqual({ version: 1, ...event, environment, release });
		})
	);
});

const KINDS = { TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError, Error };
const CODES = ['SQLITE_BUSY', 'SQLITE_CONSTRAINT', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_SOCKET'];
const causeArb = fc.record({ kind: fc.constantFrom(...(Object.keys(KINDS) as (keyof typeof KINDS)[])), code: fc.oneof(fc.constantFrom<unknown>(...CODES), fc.constantFrom<unknown>(SECRET, undefined, 7)), httpStatus: fc.oneof(fc.constantFrom<unknown>(400, 503, 599), fc.constantFrom<unknown>(399, 600, 500.5, '503', SECRET, undefined)) });

test('a failure is described by the kinds, known codes and error statuses of its causes, at most five, never by its text', () => {
	fc.assert(
		fc.property(eventArb, fc.array(causeArb, { minLength: 1, maxLength: 8, size: 'max' }), fc.boolean(), (event, chain, circular) => {
			configuration.env = {};
			const errors = chain.map(({ kind, code, httpStatus }) => Object.assign(new KINDS[kind](SECRET), { code, httpStatus }) as Error);
			for (const [index, error] of errors.entries()) error.cause = errors[index + 1] ?? (circular ? errors[0] : SECRET);
			const { record } = emit({ ...event, diagnosticError: errors[0] });
			expect(record).toMatchObject(event);
			expect(record.errorKind).toBe(chain[0].kind);
			expect(record.errorCauses).toEqual(chain.slice(0, 5).map(({ kind, code, httpStatus }) => ({ kind, code: CODES.includes(code as string) ? code : null, httpStatus: [400, 503, 599].includes(httpStatus as number) ? httpStatus : null })));
		})
	);
});

test('failures from one call site share a fingerprint that other sites do not, whatever their message', () => {
	const stackOf = (message: string, sites: number[]) => [message, ...sites.map((site) => `    at work (/private/${SECRET}.ts:${site}:9)`)].join('\n');
	const sitesArb = fc.array(fc.nat({ max: 50 }), { minLength: 1, maxLength: 12, size: 'max' });
	fc.assert(
		fc.property(eventArb, sitesArb, sitesArb, fc.string(), (event, here, there, message) => {
			configuration.env = {};
			const fingerprint = (text: string, sites: number[]) => emit({ ...event, diagnosticError: Object.assign(new Error(), { stack: stackOf(text, sites) }) }).record.errorFingerprint;
			const first = fingerprint(SECRET, here);
			expect(first).toMatch(/^[0-9a-f]{64}$/);
			expect(fingerprint(`other ${message.replaceAll('\n', ' ')}`, here)).toBe(first);
			// The innermost eight calls identify the site.
			expect(fingerprint(SECRET, there) === first).toBe(String(here.slice(0, 8)) === String(there.slice(0, 8)));
		})
	);
});

test('whatever a failure is made of, the event is still written, without a fingerprint when none can be had', () => {
	const hostile = () => { throw new Error(SECRET); };
	const brokenArb = fc.constantFrom<() => unknown>(
		() => Object.defineProperty(new Error(), 'stack', { get: hostile }),
		() => new Proxy({}, { getPrototypeOf: hostile }),
		() => Object.assign(new Error(), { stack: `    at ${'x'.repeat(65_536)}` }),
		() => Object.assign(new Error(), { stack: SECRET }),
		() => Object.assign(new Error(), { stack: undefined }),
		() => SECRET, () => null, () => 7, () => ({ stack: `    at ${SECRET}` })
	);
	fc.assert(
		fc.property(eventArb, brokenArb, (event, build) => {
			configuration.env = {};
			expect(emit({ ...event, diagnosticError: build() }).record).toMatchObject({ ...event, errorFingerprint: null });
		})
	);
	expect(emit({ type: 'request_not_found', severity: 'info', category: 'not_found', route: null, requestId: undefined, diagnosticError: SECRET }).record).toMatchObject({ errorKind: 'unknown', errorCauses: [] });
});

test('broken logging never reaches the request: a fixed line goes to stderr, or nothing if that fails too', () => {
	fc.assert(
		fc.property(eventArb, fc.constantFrom('output', 'event'), fc.boolean(), (event, broken, stderrFails) => {
			const fail = () => { throw new Error(SECRET); };
			configuration.env = {};
			for (const channel of Object.values(CHANNELS)) vi.mocked(console[channel]).mockReset().mockImplementation(broken === 'output' ? fail : () => {});
			const stderr = vi.spyOn(process.stderr, 'write').mockReset().mockImplementation(stderrFails ? fail : () => true);
			emitOperationalEvent((broken === 'event' ? Object.defineProperty({ ...event }, 'type', { get: fail }) : event) as never);
			const lines = stderr.mock.calls;
			stderr.mockRestore();
			expect(lines).toEqual([[expect.stringMatching(/^operational logging failed\n$/)]]);
		})
	);
});
