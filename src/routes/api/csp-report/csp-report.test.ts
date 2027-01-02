import fc from 'fast-check';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';

// The endpoint keeps the clock it found when it was loaded.
const clock = vi.hoisted(() => {
	const clock = { now: 0 };
	vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
	return clock;
});
import '$lib/server/testarbitraries';
import { CSP_REPORT_MAX_BYTES } from '$lib/server/cspReport';
import { POST } from './+server';

const SECRET = 'tok_5d4c3b2a19f8e7d6';
/** Each case gets its own minute of the endpoint's log allowance. */
function nextMinute() {
	vi.mocked(console.warn).mockClear();
	clock.now += 60_000;
}
beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterAll(() => vi.restoreAllMocks());

const logged = () => vi.mocked(console.warn).mock.calls.map(([line]) => JSON.parse(line));
const post = (body: string, headers: Record<string, string>) => POST({ request: new Request('https://moderaty.com/api/csp-report', { method: 'POST', body, headers }) } as never) as Promise<Response>;
const violation = (page: string) => ({ 'effective-directive': 'img-src', 'blocked-uri': `https://evil.example/${SECRET}`, 'document-uri': `https://moderaty.com${page}`, disposition: 'report' });
const item = (page: string) => ({ type: 'csp-violation', body: { effectiveDirective: 'img-src', blockedURL: `https://evil.example/${SECRET}`, documentURL: `https://moderaty.com${page}`, disposition: 'report' } });
const line = (route: string) => ({ type: 'csp_violation', directive: 'img-src', blocked: 'https://evil.example', route, disposition: 'report' });
const pageArb = fc.constantFrom([`/invite/${SECRET}`, '/invite/[token]'], [`/login?next=${SECRET}`, '/login']);
const typed = (type: string) => fc.constantFrom(type, type.toUpperCase(), `${type}; charset=utf-8`, ` ${type} ;x=y`);

test('accepted reports are logged without private parts, and unreadable items are counted', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(pageArb, { maxLength: 4 }), fc.nat({ max: 3 }), typed('application/reports+json'), typed('application/csp-report'), async (pages, unreadable, batchType, singleType) => {
			nextMinute();
			const body = JSON.stringify([...pages.map(([page]) => item(page)), ...Array.from({ length: unreadable }, () => null)]);
			expect((await post(body, { 'content-type': batchType })).status).toBe(204);
			expect(logged()).toEqual([...pages.map(([, route]) => line(route)), ...(unreadable ? [{ type: 'csp_report_items_skipped', count: unreadable }] : [])]);
			for (const [page, route] of pages) {
				nextMinute();
				expect((await post(JSON.stringify({ 'csp-report': violation(page) }), { 'content-type': singleType })).status).toBe(204);
				expect(logged()).toEqual([line(route)]);
			}
		})
	);
});

test('a wrong type, an oversized body and a malformed report each get their own refusal, and only the last is logged', async () => {
	const good = JSON.stringify({ 'csp-report': violation('/login') });
	const cases = {
		type: fc.constantFrom({ type: 'application/json' }, { type: 'text/plain' }, { type: '' }).map(({ type }) => ({ status: 415, body: good, headers: { 'content-type': type } })),
		size: fc.integer({ min: 1, max: 500 }).chain((over) => fc.constantFrom(
			{ status: 413, body: 'x'.repeat(CSP_REPORT_MAX_BYTES + over), headers: { 'content-type': 'application/csp-report' } },
			{ status: 413, body: good, headers: { 'content-type': 'application/csp-report', 'content-length': String(CSP_REPORT_MAX_BYTES + over) } }
		)),
		shape: fc.constantFrom('{"csp-report": 1}', '{', '', 'x'.repeat(CSP_REPORT_MAX_BYTES), `{"csp-report": {"document-uri": "${SECRET}"}}`).map((body) => ({ status: 400, body, headers: { 'content-type': 'application/csp-report', 'content-length': String(CSP_REPORT_MAX_BYTES) } }))
	};
	await fc.assert(
		fc.asyncProperty(fc.oneof(cases.type, cases.size, cases.shape), async ({ status, body, headers }) => {
			nextMinute();
			const reply = await post(body, headers as Record<string, string>);
			expect(reply.status).toBe(status);
			expect((await reply.json()).message).toMatch(/\w/);
			expect(logged()).toEqual(status === 400 ? [{ type: 'csp_report_rejected', reason: expect.stringMatching(/report/) }] : []);
			expect(JSON.stringify(logged())).not.toContain(SECRET);
		})
	);
});

test('a flood of reports cannot fill the log', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 3, max: 6 }), pageArb, async (batches, [page, route]) => {
			nextMinute();
			for (let sent = 0; sent < batches; sent++) await post(JSON.stringify(Array.from({ length: 20 }, () => item(page))), { 'content-type': 'application/reports+json' });
			const written = logged().length;
			expect(written).toBeLessThan(60);
			nextMinute();
			await post('[]', { 'content-type': 'application/reports+json' });
			await post(JSON.stringify({ 'csp-report': violation(page) }), { 'content-type': 'application/csp-report' });
			expect(logged()).toEqual([{ type: 'csp_report_dropped', count: 20 * batches - written }, line(route)]);
		})
	);
});
