import fc from 'fast-check';
import { expect, test } from 'vitest';
import './testarbitraries';
import { blockedSource, createReportLogger, createRouteMatcher, CspReportError, parseCspReports, readBodyWithin, reportedRoute } from './cspReport';

const LEGACY = 'application/csp-report';
const REPORTING = 'application/reports+json';
const SECRET = 'secret-9f2c1d0b';
const MAX_FIELD = 2_048;

interface Violation { directive: string; blocked: string; page: string; disposition: string }
const legacyOf = ({ directive, blocked, page, disposition }: Record<keyof Violation, unknown>) => ({ 'csp-report': { 'effective-directive': directive, 'blocked-uri': blocked, 'document-uri': page, disposition } });
const itemOf = ({ directive, blocked, page, disposition }: Record<keyof Violation, unknown>) => ({ type: 'csp-violation', body: { effectiveDirective: directive, blockedURL: blocked, documentURL: page, disposition } });

const violationArb = fc.record({
	directive: fc.constantFrom('script-src-elem', 'img-src', 'connect-src'),
	blocked: fc.constantFrom('https://evil.example', 'http://evil.example:8080', 'wss://socket.example', 'ws://socket.example', 'inline', 'eval', 'self', 'data:', 'blob:'),
	route: fc.constantFrom('/invite/[token]', '/channels/[id]/queue', '/pricing', '/', 'unmatched'),
	disposition: fc.constantFrom('enforce', 'report')
}).map((expected) => {
	const path = expected.route === 'unmatched' ? `/no-such-page/${SECRET}` : expected.route.replace(/\[\w+\]/, SECRET);
	const sent: Violation = {
		directive: expected.directive,
		blocked: expected.blocked.includes('//') ? `${expected.blocked}/${SECRET}.js?token=${SECRET}#${SECRET}` : expected.blocked.endsWith(':') ? `${expected.blocked}${SECRET}` : expected.blocked,
		page: `https://moderaty.com${path}?coupon=${SECRET}#${SECRET}`,
		disposition: expected.disposition
	};
	return { expected, sent };
});
/** One field changed so that the report no longer says what was blocked, where, or how. */
const brokenArb = fc.tuple(
	violationArb,
	fc.oneof(
		fc.record({ field: fc.constantFrom('directive', 'blocked', 'page', 'disposition'), value: fc.constantFrom<unknown>(undefined, null, '', 7, {}) }),
		fc.constantFrom({ field: 'directive', value: '<script>' }, { field: 'directive', value: 'Script-Src' }, { field: 'page', value: '/pricing' }, { field: 'disposition', value: 'block' }),
		fc.constantFrom({ field: 'directive', value: 'x'.repeat(MAX_FIELD + 1) }, { field: 'blocked', value: `https://a.example/${'x'.repeat(MAX_FIELD)}` }, { field: 'page', value: `https://a.example/${'x'.repeat(MAX_FIELD)}` })
	)
).map(([{ sent }, { field, value }]) => ({ ...sent, [field]: value }) as Record<keyof Violation, unknown>);

test('a report keeps only the directive, blocked origin, page template and disposition, and no address detail', () => {
	fc.assert(
		fc.property(violationArb, fc.constantFrom('', " 'self' https://a.example"), ({ expected, sent }, sources) => {
			const legacy = legacyOf({ ...sent, directive: sent.directive + sources });
			const parsed = parseCspReports(LEGACY, JSON.stringify(legacy));
			expect(parsed).toEqual({ violations: [expected], skipped: 0 });
			expect(JSON.stringify(parsed)).not.toContain(SECRET);
			// Older browsers name the directive only in its former field.
			const { 'effective-directive': directive, ...older } = legacy['csp-report'];
			expect(parseCspReports(LEGACY, JSON.stringify({ 'csp-report': { ...older, 'violated-directive': directive } }))).toEqual(parsed);
			expect(parseCspReports(LEGACY, JSON.stringify({ 'csp-report': { ...legacy['csp-report'], 'violated-directive': 'style-src' } }))).toEqual(parsed);
		})
	);
});

test('a batch keeps every readable violation in order and counts the rest', () => {
	const junkArb = fc.oneof(
		brokenArb.map(itemOf),
		violationArb.map(({ sent }) => ({ ...itemOf(sent), type: 'deprecation' })),
		fc.constantFrom<unknown>(null, 7, 'text', [], {}, { type: 'csp-violation' }, { type: 'csp-violation', body: null }, { type: 'csp-violation', body: [] })
	);
	const batchArb = fc.array(fc.oneof(violationArb.map(({ expected, sent }) => ({ expected, item: itemOf(sent) as unknown })), junkArb.map((item) => ({ expected: null, item }))), { maxLength: 8 });
	fc.assert(
		fc.property(batchArb, (batch) => {
			const violations = batch.flatMap(({ expected }) => expected ?? []);
			expect(parseCspReports(REPORTING, JSON.stringify(batch.map(({ item }) => item)))).toEqual({ violations, skipped: batch.length - violations.length });
		})
	);
});

test('a body that is not a report of the announced kind is refused', () => {
	const bodyArb = fc.oneof(
		brokenArb.map((broken) => [LEGACY, JSON.stringify(legacyOf(broken))]),
		fc.constantFrom('{', '', '[]', 'null', '7', '{"report":{}}', '{"csp-report":1}', '{"csp-report":[]}', '{"csp-report":null}').map((text) => [LEGACY, text]),
		fc.constantFrom('{', '', '{}', 'null', '7').map((text) => [REPORTING, text]),
		violationArb.map(({ sent }) => [REPORTING, JSON.stringify(legacyOf(sent))]),
		fc.tuple(fc.constantFrom('text/plain', 'application/json', ''), violationArb).map(([type, { sent }]) => [type, JSON.stringify(legacyOf(sent))])
	);
	fc.assert(
		fc.property(bodyArb, ([type, text]) => {
			expect(() => parseCspReports(type, text)).toThrow(CspReportError);
		}),
		{ numRuns: 300 }
	);
});

test('a field at the length limit is still read', () => {
	const filled = (value: string) => value + 'x'.repeat(MAX_FIELD - value.length);
	fc.assert(
		fc.property(violationArb, ({ expected, sent }) => {
			// A keyword such as `inline` is the whole field; anything with a scheme can carry more detail.
			const blocked = sent.blocked.includes(':') ? filled(sent.blocked) : sent.blocked;
			const report = { ...sent, directive: filled(`${sent.directive} `), blocked, page: filled(sent.page) };
			expect(parseCspReports(LEGACY, JSON.stringify(legacyOf(report)))).toEqual({ violations: [expected], skipped: 0 });
		})
	);
});

test('anything that is not a web address is reduced to its scheme, or to a fixed word', () => {
	fc.assert(
		fc.property(fc.constantFrom('data', 'blob', 'chrome-extension', 'file'), fc.stringMatching(/^[a-z0-9]{12,20}$/), (scheme, detail) => {
			expect(blockedSource(`${scheme}:${detail}`)).toBe(`${scheme}:`);
			expect(blockedSource(detail)).toBe('unparseable');
		})
	);
});

test('a path is reported as the route it renders: groups left out, fixed names before parameters, never its values', () => {
	const nameArb = fc.stringMatching(/^[a-z][a-z.+-]{1,6}$/);
	fc.assert(
		fc.property(fc.uniqueArray(nameArb, { minLength: 4, maxLength: 4 }), fc.constantFrom('', '/'), fc.boolean(), ([section, page, value, other], slash, reversed) => {
			const ids = ['/', `/(app)/${section}/[id]`, `/${section}/${page}`, `/(app)/${section}/[id]/${page}`, `/${section}/[id]/[sub]`];
			const match = createRouteMatcher(reversed ? ids.toReversed() : ids);
			expect(match('/')).toBe('/');
			expect(match(`/${section}/${page}${slash}`)).toBe(`/${section}/${page}`);
			expect(match(`/${section}/${value}${slash}`)).toBe(`/${section}/[id]`);
			expect(match(`/${section}/${value}/${page}${slash}`)).toBe(`/${section}/[id]/${page}`);
			expect(match(`/${section}/${value}/${other}${slash}`)).toBe(`/${section}/[id]/[sub]`);
			for (const path of [`/${section}`, `/${other}/${page}`, `/x/${section}/${page}`, `/${section}/${value}/${other}/more`, `/${section}//`]) expect(match(path)).toBe('unmatched');
			// A dot in a name is a dot, not any character.
			expect(createRouteMatcher([`/${section}.txt`])(`/${section}xtxt`)).toBe('unmatched');
		})
	);
	expect(reportedRoute(`/invite/${SECRET}/`)).toBe('/invite/[token]');
});

test('a body is read in full up to the byte limit and not at all beyond it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string({ unit: 'grapheme', maxLength: 30 }), fc.integer({ min: 1, max: 5 }), fc.integer({ min: -2, max: 2 }), async (text, chunk, spare) => {
			const bytes = new TextEncoder().encode(text);
			let cancelled = false;
			const body = new ReadableStream<Uint8Array>({
				start(stream) {
					for (let at = 0; at < bytes.length; at += chunk) stream.enqueue(bytes.slice(at, at + chunk));
					if (spare >= 0) stream.close();
				},
				cancel: () => { cancelled = true; }
			});
			const request = new Request('http://x/', { method: 'POST', body, duplex: 'half' } as RequestInit);
			const fits = spare >= 0 || bytes.length === 0;
			// An oversized body is dropped without waiting for its end.
			if (!fits) {
				expect(await readBodyWithin(request, bytes.length + spare)).toBeNull();
				expect(cancelled).toBe(true);
			} else if (spare >= 0) expect(await readBodyWithin(request, bytes.length + spare)).toBe(new TextDecoder().decode(bytes));
		})
	);
	expect(await readBodyWithin(new Request('http://x/', { method: 'POST' }), 4)).toBe('');
});

test('the log takes a limited number of lines a minute and accounts for every dropped one', () => {
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 4 }), fc.array(fc.oneof(fc.constantFrom(0, 0, 0, 59_999, 60_000), fc.nat({ max: 30_000 })), { maxLength: 25, size: 'max' }), (perMinute, waits) => {
			const lines: { type?: string; count?: number; n?: number; at: number }[] = [];
			let time = 1_000;
			const record = createReportLogger(perMinute, (line) => lines.push({ ...JSON.parse(line), at: time }), () => time);
			for (const [n, wait] of waits.entries()) {
				time += wait;
				record({ n });
			}
			const windowsEnd = time + 60_000;
			time = windowsEnd;
			record({ n: waits.length });

			const kept = lines.filter((line) => line.type !== 'csp_report_dropped');
			const dropped = lines.filter((line) => line.type === 'csp_report_dropped');
			expect(kept.length + dropped.reduce((sum, { count }) => sum + count!, 0)).toBe(waits.length + 1);
			expect(dropped.every(({ count }) => count! > 0)).toBe(true);
			expect(kept.map(({ n }) => n)).toEqual(kept.map(({ n }) => n!).toSorted((a, b) => a - b));
			// Within a minute of any window's first line, no more than the limit is written; a minute later writing resumes.
			for (let start = 0; start < kept.length; ) {
				const inWindow = kept.slice(start).filter(({ at }) => at < kept[start].at + 60_000).length;
				expect(inWindow).toBeLessThanOrEqual(perMinute);
				start += inWindow;
			}
			expect(kept.at(-1)!.n).toBe(waits.length);
			if (waits.length < perMinute) expect(dropped).toEqual([]);
		}),
		{ numRuns: 200 }
	);
});
