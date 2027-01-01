import { error, redirect } from '@sveltejs/kit';
import { DrizzleQueryError } from 'drizzle-orm';
import * as fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getSessionUser: vi.fn(),
	assertMigrationsCurrent: vi.fn(),
	cookieSecure: vi.fn()
}));

vi.mock('$lib/server/session', () => ({
	SESSION_COOKIE: 'moderaty_session',
	getSessionUser: mocks.getSessionUser
}));

vi.mock('$lib/server/oauthState', () => ({
	cookieSecure: mocks.cookieSecure
}));

vi.mock('$lib/server/migrationGuard', () => ({
	assertMigrationsCurrent: mocks.assertMigrationsCurrent
}));

import { LOCALE_COOKIE } from '$lib/i18n/locale';
import { PUBLIC_BLOG_ROUTE_IDS } from '$lib/server/siteIndex';
import { handle, handleError } from './hooks.server';

const logs = { info: vi.spyOn(console, 'info'), warn: vi.spyOn(console, 'warn'), error: vi.spyOn(console, 'error') };

function reset() {
	mocks.getSessionUser.mockReset().mockResolvedValue(null);
	mocks.assertMigrationsCurrent.mockReset().mockResolvedValue(undefined);
	mocks.cookieSecure.mockReset().mockReturnValue(false);
	for (const spy of Object.values(logs)) spy.mockReset().mockImplementation(() => {});
}
beforeEach(reset);

const logged = () => Object.values(logs).flatMap((spy) => spy.mock.calls);
const events = () => logged().map(([line]) => JSON.parse(line as string) as Record<string, unknown>);
const secret = fc.stringMatching(/^[a-z]{6,12}$/).map((tail) => `private-${tail}`);
const message = fc.stringMatching(/^[A-Za-z <>&"]{1,20}$/).map((text) => `said ${text}`);
const HttpFailure = (status: number, text: string) => {
	try {
		error(status, text);
	} catch (thrown) {
		return thrown;
	}
};

type Init = { route?: string | null; path?: string; method?: string; headers?: Record<string, string>; cookies?: Record<string, string>; isDataRequest?: boolean };
function makeEvent({ route = '/', path = '/', method = 'GET', headers = {}, cookies = { moderaty_session: 'session-token' }, isDataRequest = false }: Init = {}) {
	return {
		cookies: { get: (name: string) => cookies[name], set: vi.fn() },
		locals: {} as { user?: unknown; dbDown?: boolean; requestId?: string },
		url: new URL(path, 'https://preview.example'),
		route: { id: route },
		request: new Request(new URL(path, 'https://preview.example'), { method, headers }),
		isDataRequest
	};
}
type Chunk = { html: string; done: boolean };
type Transform = { transformPageChunk?: (input: Chunk) => string };
const run = (event: ReturnType<typeof makeEvent>, respond: (event: unknown, options?: Transform) => Response | Promise<Response>) => {
	const resolve = vi.fn(async (resolved: unknown, options?: Transform) => respond(resolved, options));
	return { resolve, response: Promise.resolve(handle({ event, resolve } as never)) };
};

const metadata = ['/api/health', '/api/analytics', '/api/csp-report', '/.well-known/mta-sts.txt', '/robots.txt', '/sitemap.xml', '/llms.txt'];
const databaseFree = fc.constantFrom(...metadata, ...PUBLIC_BLOG_ROUTE_IDS);
const internal = fc.constantFrom('/(app)/dashboard', '/(app)/org/switch', '/(app)/channels/[id]', '/api/cron', '/api/analytics', '/api/health', '/invite/[token]', '/demo/queue', '/consent', '/connect-channel', '/logout', '/account-deleted', '/contact/verify');
const indexable = fc.constantFrom('/', '/login', '/pricing', '/contact', '/blogs', '/privacy', '/robots.txt', '/sitemap.xml');
// The headers every response has to carry, decided for this site.
const SECURITY = Object.fromEntries([
	['strict-transport-security', 'max-age=31536000'],
	['x-content-type-options', 'nosniff'],
	['referrer-policy', 'strict-origin-when-cross-origin'],
	['x-frame-options', 'DENY'],
	['content-security-policy', "frame-ancestors 'none'"],
	['permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()']
]);
const securityOf = (response: Response) => Object.fromEntries(Object.keys(SECURITY).map((name) => [name, response.headers.get(name)]));

test('public metadata and articles answer without the database, whatever state it is in', async () => {
	await fc.assert(
		fc.asyncProperty(databaseFree, fc.boolean(), message, fc.constantFrom(200, 201, 404), async (route, broken, body, status) => {
			reset();
			if (broken) {
				mocks.assertMigrationsCurrent.mockRejectedValue(HttpFailure(503, 'behind'));
				mocks.getSessionUser.mockRejectedValue(new Error('database is locked'));
			}
			const { response } = run(makeEvent({ route }), () => new Response(body, { status }));
			expect((await response).status).toBe(status);
			expect(await (await response).text()).toBe(body);
			expect(mocks.assertMigrationsCurrent).not.toHaveBeenCalled();
			expect(mocks.getSessionUser).not.toHaveBeenCalled();
			expect(logged()).toEqual([]);
		})
	);
});

test('every response gets the security headers, its own request id, and noindex exactly on internal surfaces', async () => {
	const seen = new Set<string>();
	const outcome = fc.constantFrom('page', 'redirect', 'thrown redirect', 'unchanged', 'refused', 'crashed');
	await fc.assert(
		fc.asyncProperty(fc.oneof(internal.map((route) => [route, true] as const), indexable.map((route) => [route, false] as const)), outcome, fc.boolean(), async ([route, hidden], kind, dataRequest) => {
			reset();
			const event = makeEvent({ route, headers: { 'if-none-match': '"same"', 'x-request-id': 'client-chosen' }, isDataRequest: dataRequest });
			mocks.assertMigrationsCurrent.mockImplementation(async () => void expect(event.locals.requestId).toBeTruthy());
			const { response: answering } = run(event, () => {
				if (kind === 'refused') throw HttpFailure(403, 'refused');
				if (kind === 'crashed') throw new Error('crash');
				if (kind === 'thrown redirect') redirect(307, '/login');
				if (kind === 'redirect') return Response.redirect('https://preview.example/login', 302);
				return new Response('body', {
					headers: [
						['set-cookie', 'one=1; HttpOnly'],
						['set-cookie', 'two=2; HttpOnly'],
						['x-request-id', 'client-chosen'],
						['x-frame-options', 'ALLOWALL'],
						['referrer-policy', 'unsafe-url'],
						['etag', kind === 'unchanged' ? '"same"' : '"new"']
					]
				});
			});
			const response = await answering;
			const id = response.headers.get('x-request-id')!;
			expect(id).toBe(event.locals.requestId);
			expect(id).toMatch(/^[0-9a-f-]{36}$/);
			expect(seen.has(id)).toBe(false);
			seen.add(id);
			expect(securityOf(response)).toEqual(SECURITY);
			expect(response.headers.get('x-robots-tag')).toBe(hidden ? 'noindex' : null);
			if (kind === 'page' || kind === 'unchanged') expect(response.headers.getSetCookie()).toEqual(['one=1; HttpOnly', 'two=2; HttpOnly']);
			if (kind === 'redirect' || kind === 'thrown redirect') {
				const target = kind === 'redirect' ? 'https://preview.example/login' : '/login';
				if (dataRequest) expect(await response.json()).toEqual({ type: 'redirect', location: target });
				else expect([response.status, response.headers.get('location')]).toEqual([kind === 'redirect' ? 302 : 307, target]);
			}
		}),
		{ numRuns: 200 }
	);
});

const lookup = fc.oneof(
	fc.constant({ kind: 'nobody' as const }),
	fc.record({ kind: fc.constant('person' as const), renewed: fc.boolean(), expires: fc.date({ min: new Date('2026-01-01'), max: new Date('2030-01-01'), noInvalidDate: true }) }),
	fc.record({ kind: fc.constant('refused' as const), status: fc.constantFrom(500, 503) }),
	fc.record({ kind: fc.constant('outage' as const), wrapped: fc.boolean() })
);
const migrations = fc.oneof({ weight: 3, arbitrary: fc.constant('current' as const) }, { weight: 1, arbitrary: fc.constantFrom('behind' as const, 'outage' as const) });

test('the session decides who is asking; a database outage degrades to maintenance and a refusal fails loudly', async () => {
	await fc.assert(
		fc.asyncProperty(
			migrations,
			lookup,
			fc.option(secret, { nil: undefined }),
			secret,
			fc.boolean(),
			fc.boolean(),
			async (schema, session, token, leak, secure, sinkBroken) => {
				reset();
				const outage = (wrapped: boolean) => (wrapped ? new DrizzleQueryError('select * from sessions where id = ?', [leak], new Error(leak)) : new TypeError(leak));
				mocks.cookieSecure.mockReturnValue(secure);
				if (schema === 'behind') mocks.assertMigrationsCurrent.mockRejectedValue(HttpFailure(503, leak));
				if (schema === 'outage') mocks.assertMigrationsCurrent.mockRejectedValue(outage(false));
				const person = { id: leak };
				if (session.kind === 'person') mocks.getSessionUser.mockResolvedValue({ user: person, renewed: session.renewed, expiresAt: session.expires.toISOString() });
				if (session.kind === 'refused') mocks.getSessionUser.mockRejectedValue(HttpFailure(session.status, leak));
				if (session.kind === 'outage') mocks.getSessionUser.mockRejectedValue(outage(session.wrapped));
				const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
				if (sinkBroken) logs.error.mockImplementation(() => { throw new Error('sink failed'); });
				const event = makeEvent({ route: '/(app)/dashboard', cookies: token === undefined ? {} : { moderaty_session: token } });

				const { response: answering, resolve } = run(event, () => new Response('page'));
				const response = await answering;
				const complaints = stderr.mock.calls.length;
				stderr.mockRestore();

				const asked = schema === 'current';
				const refused = schema === 'behind' || (asked && session.kind === 'refused');
				const down = schema === 'outage' || (asked && session.kind === 'outage');
				expect(mocks.getSessionUser.mock.calls).toEqual(asked ? [[token]] : []);
				expect(response.status).toBe(refused ? (session.kind === 'refused' && asked ? session.status : 503) : 200);
				expect(resolve.mock.calls.length).toBe(refused ? 0 : 1);
				expect(event.locals.dbDown).toBe(down ? true : undefined);
				if (!refused) expect(event.locals.user).toBe(!down && session.kind === 'person' ? person : null);

				const renewed = asked && session.kind === 'person' && session.renewed && token !== undefined;
				expect(event.cookies.set.mock.calls).toEqual(
					renewed ? [['moderaty_session', token, { path: '/', httpOnly: true, sameSite: 'lax', secure, expires: session.expires }]] : []
				);

				// A failure is logged once, by category, without the token or the cause.
				const failed = refused || down;
				expect(logs.error.mock.calls.length).toBe(failed ? 1 : 0);
				expect(complaints).toBe(failed && sinkBroken ? 1 : 0);
				expect(JSON.stringify(logged())).not.toContain(leak);
				if (failed && !sinkBroken) {
					const [record] = events();
					expect(record).toMatchObject({
						type: schema === 'current' ? 'session_lookup_failed' : 'migration_check_failed',
						severity: 'error',
						category: down ? 'database' : schema === 'behind' ? 'deployment' : 'integrity',
						route: '/(app)/dashboard',
						requestId: event.locals.requestId
					});
					// Only an unexpected failure carries diagnostics.
					expect('errorFingerprint' in record).toBe(down);
				}
			}
		),
		{ numRuns: 300 }
	);
});

// How much a client wants each representation, per its most specific matching range.
const range = fc.record({
	media: fc.oneof({ weight: 3, arbitrary: fc.constantFrom('application/json', 'text/html') }, { weight: 2, arbitrary: fc.constantFrom('application/*', 'text/*', '*/*') }),
	// Few distinct weights, so ties and near-ties come up often.
	q: fc.oneof({ weight: 3, arbitrary: fc.constantFrom(undefined, '0.5', '1') }, { weight: 1, arbitrary: fc.constantFrom('0', '0.2', '1.5', '-1', 'high') }),
	spaced: fc.boolean()
});
type Range = { media: string; q?: string };
function prefersJson(ranges: Range[]): boolean {
	const usable = ranges.map((one, order) => ({ ...one, order, quality: one.q === undefined ? 1 : Number(one.q) }))
		.filter((one) => one.quality >= 0 && one.quality <= 1);
	const rank = (type: string) => {
		const exact = [type, `${type.split('/')[0]}/*`, '*/*'];
		const best = usable.filter((one) => exact.includes(one.media)).toSorted((a, b) => exact.indexOf(a.media) - exact.indexOf(b.media))[0];
		return best && best.quality > 0 ? [best.quality, 2 - exact.indexOf(best.media), -best.order] : null;
	};
	const [json, html] = [rank('application/json'), rank('text/html')];
	if (!json) return false;
	if (!html) return true;
	const first = json.findIndex((value, index) => value !== html[index]);
	return first === -1 || json[first] > html[first];
}

test('a failure is answered in the form the client asked for, and never with the thrown detail', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.option(fc.uniqueArray(range, { minLength: 1, maxLength: 4, selector: (one) => one.media }), { nil: undefined }),
			fc.oneof({ weight: 4, arbitrary: fc.constant('navigation') }, { weight: 1, arbitrary: fc.constantFrom('data', 'enhanced form', 'plain post', 'tagged read') }),
			fc.constantFrom('refused', 'crashed', 'hostile'),
			message,
			secret,
			fc.constantFrom('/login', '/account-deleted', '/(app)/dashboard'),
			async (accept, client, kind, text, leak, path) => {
				reset();
				const headers: Record<string, string> = accept ? { accept: accept.map(({ media, q, spaced }) => media + (q === undefined ? '' : `${spaced ? ' ; ' : ';'}q=${q}`)).join(', ') } : {};
				// Only a POST that carries the action header is an enhanced form; either alone is not.
				if (client === 'enhanced form' || client === 'tagged read') headers['x-sveltekit-action'] = 'true';
				const hostile = Object.defineProperty({}, 'message', { get() { throw new Error(leak); } });
				const failure = kind === 'refused' ? HttpFailure(409, text) : kind === 'crashed' ? new Error(leak) : hostile;
				const event = makeEvent({ route: path, path, method: client === 'enhanced form' || client === 'plain post' ? 'POST' : 'GET', headers, cookies: { [LOCALE_COOKIE]: 'pt-BR' }, isDataRequest: client === 'data' });

				const response = await run(event, () => { throw failure; }).response;

				const status = kind === 'refused' ? 409 : 500;
				const body = kind === 'refused' ? { message: text } : { status, message: 'Internal Error', supportReference: event.locals.requestId };
				expect(response.status).toBe(status);
				expect(securityOf(response)).toEqual(SECURITY);
				const type = response.headers.get('content-type');
				const rendered = await response.text();
				expect(rendered).not.toContain(leak);
				expect(JSON.stringify(logged())).not.toContain(leak);
				const wantsJson = client === 'data' || prefersJson(accept ?? [{ media: 'text/html' }]);
				if (client === 'enhanced form') expect(JSON.parse(rendered)).toEqual({ type: 'error', error: expect.objectContaining(body) });
				else if (wantsJson) expect([type, JSON.parse(rendered)]).toEqual(['application/json', expect.objectContaining(body)]);
				else {
					expect(type).toBe('text/html; charset=utf-8');
					expect(rendered).toContain('<html lang="en">');
					expect(rendered).toContain(String(status));
					const escaped = (kind === 'refused' ? text : 'Internal Error').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
					expect(rendered).toContain(escaped);
					expect(rendered.includes(event.locals.requestId!)).toBe(kind !== 'refused');
					expect(rendered).not.toContain('%sveltekit');
				}
			}
		),
		{ numRuns: 1000 }
	);
});

const tag = fc.constantFrom('"a"', 'W/"a"', '"a-extra"', '"b,a"', '"b"');
const opaque = (value: string) => value.replace(/^W\//, '');

test('an unchanged page is answered 304 only for a successful read whose tag matches', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'),
			fc.constantFrom(200, 201, 404),
			fc.option(tag),
			fc.option(fc.oneof(fc.constant(['*']), fc.array(tag, { minLength: 1, maxLength: 3 }))),
			async (method, status, etag, wanted) => {
				reset();
				const headers: Record<string, string> = wanted ? { 'if-none-match': wanted.join(', ') } : {};
				const event = makeEvent({ method, headers });
				const sent = new Headers({ 'cache-control': 'private, max-age=0', 'content-type': 'text/html', vary: 'cookie', 'set-cookie': 'one=1' });
				if (etag !== null) sent.set('etag', etag);

				const response = await run(event, () => new Response(method === 'HEAD' ? null : 'the page', { status, headers: sent })).response;

				const unchanged = (method === 'GET' || method === 'HEAD') && status === 200 && etag !== null && wanted !== null && (wanted[0] === '*' || wanted.some((one) => opaque(one) === opaque(etag)));
				expect(response.status).toBe(unchanged ? 304 : status);
				expect(await response.text()).toBe(unchanged || method === 'HEAD' ? '' : 'the page');
				expect(response.headers.get('content-type')).toBe(unchanged ? null : 'text/html');
				expect([response.headers.get('etag'), response.headers.get('cache-control'), response.headers.get('vary'), response.headers.get('set-cookie')]).toEqual([etag, 'private, max-age=0', 'cookie', 'one=1']);
			}
		),
		{ numRuns: 3000 }
	);
});

test('a data request gets a redirect as data the browser can follow, and nothing else is rewritten', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(200, 299, 300, 302, 303, 307, 308, 400), fc.boolean(), fc.boolean(), async (status, located, dataRequest) => {
			reset();
			const headers = new Headers({ 'content-type': 'text/html', 'content-length': '4', 'content-encoding': 'identity', etag: '"a"', 'cache-control': 'public, max-age=3600' });
			if (located) headers.set('location', '/login');
			const event = makeEvent({ isDataRequest: dataRequest });

			const response = await run(event, () => new Response('body', { status, headers })).response;

			const rewritten = dataRequest && located && status >= 300 && status <= 308;
			expect(response.status).toBe(rewritten ? 200 : status);
			const payload = await response.text();
			if (rewritten) {
				expect(JSON.parse(payload)).toEqual({ type: 'redirect', location: '/login' });
				expect(response.headers.get('content-type')).toBe('application/json');
				expect(response.headers.get('cache-control')).toBe('private, no-store');
				expect([response.headers.get('location'), response.headers.get('etag'), response.headers.get('content-encoding')]).toEqual([null, null, null]);
				expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(payload)));
			} else {
				expect(payload).toBe('body');
				expect([response.headers.get('content-type'), response.headers.get('etag'), response.headers.get('cache-control')]).toEqual(['text/html', '"a"', 'public, max-age=3600']);
			}
		})
	);
});

const titles = fc.integer({ min: 0, max: 2 }).map((count) => Array.from({ length: count }, (_, index) => `<title>t${index}</title>`).join(''));

test('a page is served in the reader’s language only where it is translated, and only with exactly one title', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(['/login', true], ['/login/', true], ['/account-deleted', true], ['/dashboard', false], ['/', false]),
			fc.constantFrom('pt-BR', 'en', 'fr', undefined),
			fc.constantFrom('pt-BR,pt;q=0.9', 'en-US,en;q=0.9', undefined),
			titles,
			fc.boolean(),
			fc.boolean(),
			async ([path, translated], cookie, accepted, head, closed, streamed) => {
				reset();
				const first = `<html lang="en"><head>${head}${closed ? '</head>' : ''}<body>`;
				const later = '<svg><title>icon</title></svg></body></html>';
				const event = makeEvent({ route: '/login', path: String(path), headers: accepted ? { 'accept-language': accepted } : {}, cookies: cookie ? { [LOCALE_COOKIE]: cookie } : {} });

				const response = await run(event, (_resolved, options) => {
					const chunks = streamed ? [{ html: first, done: false }, { html: later, done: true }] : [{ html: first + later, done: true }];
					return new Response(chunks.map((chunk) => options!.transformPageChunk!(chunk)).join(''));
				}).response;

				const served = closed && head.split('<title>').length === 2;
				expect(response.status).toBe(served ? 200 : 500);
				const html = await response.text();
				// A broken document is never passed on.
				if (!served) {
					expect(html).not.toContain(later);
				} else {
					const chosen = cookie === 'pt-BR' || cookie === 'en' ? cookie : accepted?.startsWith('pt') ? 'pt-BR' : 'en';
					// Only the language tag may differ from what was rendered.
					const untagged = (page: string) => page.replace(/ lang="[^"]*"/, '');
					expect(untagged(html)).toBe(untagged(first + later));
					if (!streamed) expect(html).toContain(`<html lang="${translated ? chosen : 'en'}">`);
				}
			}
		),
		{ numRuns: 300 }
	);
});

const thrown = fc.oneof(
	secret.map((text) => ({ error: new TypeError(text), abortLike: false, hidden: text })),
	secret.map((text) => ({ error: Object.assign(new Error(text), { status: 404 }), abortLike: false, hidden: text })),
	fc.constantFrom(
		{ error: new Error('aborted') as unknown, abortLike: true, hidden: 'no-such' },
		{ error: Object.assign(new Error('gone'), { name: 'AbortError' }), abortLike: true, hidden: 'no-such' },
		{ error: { code: 'ECONNRESET' }, abortLike: true, hidden: 'no-such' },
		{ error: Object.defineProperty({}, 'message', { get() { throw new Error('private-getter'); } }), abortLike: false, hidden: 'private-getter' },
		{ error: null, abortLike: false, hidden: 'no-such' },
		{ error: 'aborted', abortLike: false, hidden: 'no-such' }
	)
);
const failureArb = fc.oneof(
	fc.record({ kind: fc.constant('app' as const), status: fc.constantFrom(403, 404, 500), text: message }),
	fc.record({ kind: fc.constant('framework' as const), status: fc.constantFrom(404, 405, 413, 500), text: message }),
	thrown.map((one) => ({ kind: 'unknown' as const, ...one }))
);

test('only real defects are logged as errors, with a support reference and no thrown detail', async () => {
	await fc.assert(
		fc.asyncProperty(failureArb, fc.boolean(), fc.uuid({ version: 4 }), async (failure, disconnected, requestId) => {
			reset();
			const controller = new AbortController();
			if (disconnected) controller.abort();
			const event = { request: new Request('https://preview.example/', { signal: controller.signal }), route: { id: '/(app)/channels/[id]/feedback' }, locals: { requestId } };
			const input = failure.kind === 'unknown'
				? { kind: 'unknown' as const, error: failure.error, event }
				: { kind: failure.kind, error: { status: failure.status, message: failure.text }, event };

			const result = await handleError(input as never);

			if (failure.kind === 'app') {
				expect(result).toBe(input.error);
				expect(logged()).toEqual([]);
			} else {
				const shown = failure.kind === 'framework' ? failure.text : 'Internal Error';
				const gone = disconnected && failure.kind === 'unknown' && failure.abortLike;
				const missing = !gone && failure.kind === 'framework' && failure.status === 404;
				expect(result).toEqual(gone || missing ? { message: shown } : { message: shown, supportReference: requestId });
				const [type, level, category] = gone
					? ['request_disconnected', 'warn', 'client_disconnect']
					: missing ? ['request_not_found', 'warn', 'not_found'] : ['unexpected_server_error', 'error', 'unexpected'];
				expect(events()).toEqual([expect.objectContaining({ type, severity: level, category, route: '/(app)/channels/[id]/feedback', requestId })]);
				expect(logs[level as 'warn' | 'error']).toHaveBeenCalledOnce();
				if (failure.kind === 'unknown' && !gone && failure.error instanceof Error) {
					// The defect can be told apart and grouped without its message.
					expect(events()[0]).toMatchObject({
						errorKind: failure.error instanceof TypeError ? 'TypeError' : 'Error',
						errorFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
					});
				}
				if (failure.kind === 'unknown') expect(JSON.stringify(logged())).not.toContain(failure.hidden);
				else if (level === 'error') expect(events()[0].errorCauses).toEqual([{ kind: 'Error', code: null, httpStatus: failure.status }]);
			}
		}),
		{ numRuns: 300 }
	);
});
