import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { addConnectSource, analyticsConnectOrigin, applySecurityHeaders, SECURITY_HEADERS } from './securityHeaders';
import './testarbitraries';

const REPORT_ONLY = 'content-security-policy-report-only';

const labelArb = fc.stringMatching(/^[a-z]([a-z0-9]{0,8}[a-z0-9])?$/);
const hostArb = labelArb.map((label) => `${label}.example`);
const onArb = fc
	.record({ umami: hostArb, slash: fc.constantFrom('', '/'), id: fc.uuid(), hosts: fc.array(hostArb, { minLength: 1, maxLength: 3 }) })
	.map(({ umami, slash, id, hosts }) => ({
		origin: `https://${umami}`,
		env: { ANALYTICS_ENABLED: 'true', UMAMI_URL: `https://${umami}${slash}`, UMAMI_WEBSITE_ID: id, ANALYTICS_ALLOWED_HOSTNAMES: hosts.join(', ') }
	}));
const offArb = fc.constantFrom(undefined, '', 'false').chain((value) => onArb.map(({ env }) => ({ ...env, ANALYTICS_ENABLED: value })));
/** Settings with one mistake, and what the error has to be about. */
const brokenArb = fc
	.tuple(
		onArb,
		fc.constantFrom(
			{ change: { ANALYTICS_ENABLED: 'yes' }, about: /ANALYTICS_ENABLED/ },
			{ change: { ANALYTICS_ENABLED: 'TRUE' }, about: /ANALYTICS_ENABLED/ },
			{ change: { UMAMI_URL: 'http://umami.example' }, about: /HTTPS origin/ },
			{ change: { UMAMI_URL: 'not a url' }, about: /HTTPS origin/ },
			{ change: { UMAMI_URL: undefined }, about: /HTTPS origin/ },
			{ change: { UMAMI_WEBSITE_ID: undefined }, about: /website UUID/ },
			{ change: { ANALYTICS_ALLOWED_HOSTNAMES: 'good.example,not a host' }, about: /ANALYTICS_ALLOWED_HOSTNAMES/ },
			{ change: { ANALYTICS_ALLOWED_HOSTNAMES: undefined }, about: /ANALYTICS_ALLOWED_HOSTNAMES/ }
		)
	)
	.map(([{ env }, { change, about }]) => ({ env: { ...env, ...change }, about }));

// Other directives, one of which only starts like the one that matters.
const otherArb = fc.uniqueArray(fc.constantFrom("default-src 'self'", "connect-src-elem 'self'", 'report-uri /api/csp-report', "img-src 'self' data:", 'upgrade-insecure-requests'), { maxLength: 5 });
const separatorArb = fc.constantFrom(';', '; ', ' ; ');
const policyArb = fc
	.record({ before: otherArb, after: otherArb, separator: separatorArb, sources: fc.constantFrom('', " 'self'", "  'self' https://a.example"), end: fc.constantFrom('', ';') })
	.map(({ before, after, separator, sources, end }) => ({ before, after, sources, text: [...before, `connect-src${sources}`, ...after].join(separator) + end }));

function configure(settings: Record<string, string | undefined>) {
	for (const key of Object.keys(mocks.env)) delete mocks.env[key];
	Object.assign(mocks.env, settings);
}

/** The headers a response ends up with. */
function headersAfter(settings: Record<string, string | undefined>, policy: string | null) {
	configure(settings);
	const headers = new Headers({ 'x-frame-options': 'SAMEORIGIN', 'x-own': 'kept' });
	if (policy !== null) headers.set(REPORT_ONLY, policy);
	applySecurityHeaders(headers);
	return headers;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

test('a source is added to connect-src and to no other directive', () => {
	fc.assert(
		fc.property(policyArb, hostArb, ({ before, after, sources, text }, source) => {
			expect(addConnectSource(text, source).split('; ')).toEqual([...before, `connect-src${sources} ${source}`, ...after]);
		})
	);
});

test('a policy with no connect-src is an error, even beside a directive that starts like it', () => {
	fc.assert(
		fc.property(otherArb, hostArb, (directives, source) => {
			expect(() => addConnectSource(directives.join('; '), source)).toThrow(/connect-src/);
		})
	);
});

test('the analytics address counts only when analytics is on and every setting is right', () => {
	fc.assert(
		fc.property(onArb, offArb, brokenArb, (on, off, broken) => {
			configure(on.env);
			expect(analyticsConnectOrigin()).toBe(on.origin);
			configure(off);
			expect(analyticsConnectOrigin()).toBeNull();
			configure(broken.env);
			expect(analyticsConnectOrigin).toThrow(broken.about);
		})
	);
});

test('every response gets every security header, and the report-only policy allows analytics exactly when it is on', () => {
	fc.assert(
		fc.property(onArb, offArb, fc.boolean(), fc.option(policyArb, { nil: null }), (on, off, enabled, policy) => {
			const text = policy?.text.trim() ?? null;
			const headers = headersAfter(enabled ? on.env : off, text);
			for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(headers.get(name)).toBe(value);
			expect(headers.get('x-own')).toBe('kept');
			expect(headers.get(REPORT_ONLY)).toBe(text !== null && enabled ? addConnectSource(text, on.origin) : text);
		})
	);
});

test('pages cannot be framed, sniffed or loaded without HTTPS, and the enforced policy restricts only framing', () => {
	fc.assert(
		fc.property(onArb, offArb, fc.boolean(), fc.option(policyArb, { nil: null }), (on, off, enabled, policy) => {
			const headers = headersAfter(enabled ? on.env : off, policy?.text.trim() ?? null);
			expect(headers.get('x-frame-options')).toBe('DENY');
			expect(headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
			expect(headers.get('x-content-type-options')).toBe('nosniff');
			expect(headers.get('referrer-policy')).toMatch(/^strict-origin/);
			const transport = headers.get('strict-transport-security')!;
			expect(Number(/^max-age=(\d+)$/.exec(transport)?.[1])).toBeGreaterThanOrEqual(365 * 24 * 60 * 60);
			for (const denied of headers.get('permissions-policy')!.split(', ')) expect(denied).toMatch(/^[a-z]+=\(\)$/);
		})
	);
});

test('a wrong analytics setting leaves the policy as it was, and is logged with its cause at most once a minute, only for a response that has one', () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.useFakeTimers();
	// Each run starts later than every log of the run before it.
	let clock = Date.now();
	fc.assert(
		fc.property(brokenArb, policyArb, fc.array(fc.oneof(fc.integer({ min: 0, max: 90_000 }), fc.constantFrom(59_999, 60_000)), { minLength: 1, maxLength: 6 }), (broken, policy, waits) => {
			clock += 600_000;
			vi.setSystemTime(clock);
			log.mockClear();
			// A response with no report-only policy gets none, and reads no settings.
			expect(headersAfter(broken.env, null).has(REPORT_ONLY)).toBe(false);
			expect(log).not.toHaveBeenCalled();
			let lastLogged = -Infinity;
			for (const wait of waits) {
				clock += wait;
				vi.setSystemTime(clock);
				log.mockClear();
				expect(headersAfter(broken.env, policy.text.trim()).get(REPORT_ONLY)).toBe(policy.text.trim());
				const due = clock - lastLogged >= 60_000;
				expect(log.mock.calls.length).toBe(due ? 1 : 0);
				if (!due) continue;
				lastLogged = clock;
				expect(log.mock.calls[0][0]).toMatch(/analytics origin not added/);
				expect(String(log.mock.calls[0][1])).toMatch(broken.about);
			}
		})
	);
});
