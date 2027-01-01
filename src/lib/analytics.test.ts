import * as fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createAnalyticsClient, getAnalyticsOptOut, readMarketingClick, setAnalyticsOptOut } from './analytics';
import { parseMarketingClick, type MarketingEvent, type MarketingPlacement } from './analytics-policy';

const HOST = 'moderaty.example';
const ORIGIN = `https://${HOST}`;
const COLLECTOR = 'https://collector.example';
const OPT_OUT_KEY = 'moderaty.analytics.optOut';
const UNAVAILABLE = 'Optional usage measurement is unavailable.';
const SITE = '11111111-2222-4333-8444-555555555555';
const OTHER_SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const good = { umamiUrl: COLLECTOR, websiteId: SITE, hostname: HOST };
/** Whether a request went to this origin. */
const wentTo = (url: string, origin: string) => new URL(url, ORIGIN).origin === origin;

type Request = { url: string; options: RequestInit };
type Reply = (request: Request) => Promise<Response>;

/** A fresh browser with a scripted server and collector, for one client. */
function browser(at = '/', referrer = '', privacy = 'none', origin = ORIGIN) {
	vi.mocked(console.error).mockClear();
	const storage = new Map<string, string>();
	const events: string[] = [];
	const listeners: (() => void)[] = [];
	const window = {
		location: new URL(at, origin),
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => void storage.set(key, value),
			removeItem: (key: string) => void storage.delete(key)
		},
		dispatchEvent: (event: Event) => {
			events.push(event.type);
			for (const listener of listeners) listener();
			return true;
		},
		doNotTrack: privacy === 'window' ? 'yes' : undefined
	};
	const world = {
		window,
		storage,
		events,
		listeners,
		requests: [] as Request[],
		failure: vi.fn(),
		configure: (async () => Response.json(good)) as Reply,
		collect: (async () => Response.json({ cache: 'token' })) as Reply,
		go(path: string) {
			window.location = new URL(path, origin);
		},
		/** What reached the collector. */
		sent: () => world.requests.filter((request) => wentTo(request.url, COLLECTOR)).map((request) => ({ ...request, payload: JSON.parse(request.options.body as string).payload })),
		reports: () => world.requests.filter((request) => wentTo(request.url, ORIGIN) && request.options.method === 'POST'),
		lastCache: () => (world.sent().at(-1)!.options.headers as Record<string, string>)['x-umami-cache'],
		client: () => createAnalyticsClient({ onFailure: world.failure }),
		view: (client: ReturnType<typeof createAnalyticsClient>, signal?: AbortSignal) => client.pageview(new URL(window.location.href), signal)
	};
	vi.stubGlobal('window', window);
	vi.stubGlobal('document', { referrer });
	vi.stubGlobal('navigator', { doNotTrack: privacy === 'dnt' ? '1' : '0', globalPrivacyControl: privacy === 'gpc' });
	vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
		const request = { url, options };
		world.requests.push(request);
		if (wentTo(url, COLLECTOR)) return world.collect(request);
		return options.method === 'POST' ? new Response(null, { status: 204 }) : world.configure(request);
	}));
	return world;
}

const logs = () => vi.mocked(console.error).mock.calls.flat().map(String).join(' ');

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Places a visitor can be, with what is measured there (null when nothing may be). */
const PLACES: { path: string; url: string | null }[] = [
	{ path: '/', url: '/' },
	{ path: '/#regulars', url: '/' },
	{ path: '/?ignored=secret', url: '/' },
	{ path: '/pricing', url: '/pricing' },
	{ path: '/pricing?utm_source=google&gclid=secret', url: '/pricing?utm_source=google' },
	{ path: '/?utm_medium=email&utm_source=newsletter', url: '/?utm_source=newsletter&utm_medium=email' },
	{ path: '/?utm_source=newsletter&utm_medium=email', url: '/?utm_source=newsletter&utm_medium=email' },
	{ path: '/blogs/', url: '/blogs/' },
	{ path: '/login', url: null },
	{ path: '/consent?state=secret', url: null },
	{ path: '/?%74OKEN=secret', url: null }
];
/** Where the visitor came from, and what the first pageview may say about it. */
const REFERRERS: { from: string; shown: string | null }[] = [
	{ from: '', shown: '' },
	{ from: 'https://ref.example/private?email=secret', shown: 'https://ref.example' },
	{ from: `${ORIGIN}/pricing`, shown: '' },
	{ from: `${ORIGIN}/consent?state=secret`, shown: null }
];
/** What the server can answer when asked for the measurement settings. */
const SETTINGS = {
	same: good,
	trailingSlash: { ...good, umamiUrl: `${COLLECTOR}/`, websiteId: SITE.toUpperCase() },
	otherSite: { ...good, websiteId: OTHER_SITE },
	off: null,
	otherHost: { ...good, hostname: 'fork.example' }
};

const PAIRS = ['connect_click', 'pricing_click', 'source_click', 'contact_click', 'login'];
const SPOTS = ['nav', 'hero', 'footer', 'pricing_contact', 'email=secret'];

type Step =
	| { kind: 'go'; place: (typeof PLACES)[number] }
	| { kind: 'view'; stale?: (typeof PLACES)[number] }
	| { kind: 'click'; name: string; placement: string }
	| { kind: 'settings'; to: keyof typeof SETTINGS }
	| { kind: 'optOut' | 'optIn' | 'preferenceChanged' | 'stop' };

// Weighted so that most runs stay on public pages long enough to send something.
const place = fc.oneof({ arbitrary: fc.constantFrom(...PLACES.filter((p) => p.url !== null)), weight: 6 }, { arbitrary: fc.constantFrom(...PLACES.filter((p) => p.url === null)), weight: 1 });
const go = fc.record({ kind: fc.constant('go' as const), place });
const view = fc.record({ kind: fc.constant('view' as const), stale: fc.option(fc.constantFrom(...PLACES), { nil: undefined, freq: 8 }) });
const click = fc.record({ kind: fc.constant('click' as const), name: fc.constantFrom(...PAIRS), placement: fc.constantFrom(...SPOTS) });
const settings = fc.record({ kind: fc.constant('settings' as const), to: fc.constantFrom(...(Object.keys(SETTINGS) as (keyof typeof SETTINGS)[])) });
const control = fc.record({ kind: fc.constantFrom('optOut' as const, 'optIn' as const, 'preferenceChanged' as const, 'stop' as const) });
/** A visit is mostly page loads and clicks, with a change of settings or preference now and then. */
const steps: fc.Arbitrary<Step[]> = fc
	.array(
		fc.oneof(
			{ arbitrary: fc.tuple(go, view, click), weight: 6 },
			{ arbitrary: fc.tuple(settings, go, view, click), weight: 3 },
			{ arbitrary: fc.tuple(control, view, click), weight: 2 },
			{ arbitrary: fc.tuple(fc.oneof(go, view, click, settings, control)), weight: 3 }
		),
		{ maxLength: 6 }
	)
	.map((chunks) => chunks.flat());
const visit = fc.record({
	start: place,
	referrer: fc.oneof({ arbitrary: fc.constantFrom(...REFERRERS.slice(0, 3)), weight: 6 }, { arbitrary: fc.constant(REFERRERS[3]), weight: 1 }),
	privacy: fc.oneof({ arbitrary: fc.constant('none'), weight: 8 }, { arbitrary: fc.constantFrom('dnt', 'gpc', 'window'), weight: 1 }),
	steps
});

test('across a whole visit, only allowed pages and clicks are sent, each pageview once, until the document is ruled out', async () => {
	await fc.assert(
		fc.asyncProperty(visit, async ({ start, referrer, privacy, steps }) => {
			const world = browser(start.path, referrer.from, privacy);
			let token = 0;
			let answer: (typeof SETTINGS)[keyof typeof SETTINGS] = good;
			world.configure = async () => Response.json(answer);
			world.collect = async () => Response.json({ cache: `token-${++token}` });

			// What the client should remember.
			let at = start;
			let dead = false;
			let optedOut = false;
			let measuring: string | null = null; // the website ID clicks are sent to
			let cache: string | undefined;
			let lastUrl: string | undefined;
			let viewed = false;
			let asked = 0;
			const expected: { payload: object; cache: string | undefined }[] = [];
			const allowed = () => {
				dead ||= at.url === null || referrer.shown === null || privacy !== 'none' || optedOut;
				return !dead;
			};
			const deliver = (payload: object) => {
				expected.push({ payload, cache });
				cache = `token-${expected.length}`;
			};
			const titles: Record<string, string> = { '/': 'Home', '/pricing': 'Pricing', '/blogs/': 'YouTube comment moderation blog' };
			const page = (website: string, from: string) => ({ website, hostname: HOST, url: at.url!, title: titles[at.url!.split('?')[0]], referrer: from });

			const client = world.client();
			allowed();
			for (const next of steps) {
				if (next.kind === 'go') {
					at = next.place;
					world.go(at.path);
				} else if (next.kind === 'settings') answer = SETTINGS[next.to];
				else if (next.kind === 'view') {
					let outcome = 'skipped';
					const asking = next.stale ?? at;
					if (allowed() && asking.url === at.url && at.url !== lastUrl) {
						lastUrl = at.url!;
						asked++;
						const website = answer && answer.hostname === HOST ? answer.websiteId.toLowerCase() : null;
						if (website !== measuring) cache = undefined;
						measuring = website;
						if (website) {
							deliver(page(website, viewed ? '' : referrer.shown!));
							viewed = true;
							outcome = 'sent';
						}
					}
					expect(await client.pageview(new URL(asking.path, ORIGIN))).toBe(outcome);
				} else if (next.kind === 'click') {
					const reviewed = parseMarketingClick(next.name, next.placement);
					let outcome = 'skipped';
					if (allowed() && reviewed && measuring) {
						// A click carries the page it happened on, with that page's own referrer.
						deliver({ ...page(measuring, referrer.shown!), name: next.name, data: { placement: next.placement } });
						outcome = 'sent';
					}
					expect(await client.click(next.name as MarketingEvent, next.placement as MarketingPlacement)).toBe(outcome);
				} else if (next.kind === 'stop') {
					client.stop();
					dead = true;
					measuring = null;
				} else if (next.kind === 'preferenceChanged') {
					client.preferenceChanged();
					allowed();
				} else {
					optedOut = next.kind === 'optOut';
					setAnalyticsOptOut(optedOut);
				}
			}

			const sent = world.sent();
			expect(sent.map((request) => request.payload)).toStrictEqual(expected.map((one) => one.payload));
			expect(sent.map((request) => (request.options.headers as Record<string, string>)['x-umami-cache'])).toEqual(expected.map((one) => one.cache));
			expect(world.requests.filter((request) => !wentTo(request.url, COLLECTOR)).map((request) => request.url)).toEqual(
				Array(asked).fill(`${ORIGIN}/api/analytics?hostname=${HOST}`)
			);
			for (const request of world.requests) {
				expect(request.options).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', signal: expect.any(AbortSignal) });
				if (wentTo(request.url, COLLECTOR)) {
					expect(request.url).toBe(`${COLLECTOR}/api/send`);
					expect(request.options).toMatchObject({ method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' } });
					expect(JSON.parse(request.options.body as string).type).toBe('event');
					expect(request.options.body).not.toContain('secret');
				} else expect(request.options.cache).toBe('no-store');
			}
			expect(world.failure).not.toHaveBeenCalled();
			vi.unstubAllGlobals();
		}),
		{ numRuns: 1000 }
	);
});

/** A response that fails in one of the ways a server can. */
const transport = fc.constantFrom('network', 'status', 'not-json') as fc.Arbitrary<'network' | 'status' | 'not-json'>;
const failing = (mode: 'network' | 'status' | 'not-json', usable: unknown = good): Reply => async () => {
	if (mode === 'network') throw new Error('token=secret');
	return mode === 'status' ? Response.json(usable, { status: 503 }) : new Response('token=secret');
};
const badSettings = fc.oneof(
	fc.constantFrom<unknown>({}, [], false, 'secret', 3),
	fc.record({
		websiteId: fc.constantFrom('not-uuid', `${SITE}0`, `0${SITE}`, SITE.replace('4333', '9333'), 7)
	}).map((broken) => ({ ...good, ...broken })),
	fc.constantFrom('', `${HOST}.`, 'a'.repeat(101), `-${HOST}`, `${HOST}-`, 'Moderaty.example', 7).map((hostname) => ({ ...good, hostname })),
	fc.constantFrom('http://collector.example', 'https://user:secret@collector.example', 'https://:secret@collector.example', 'https://user@collector.example',
		`${COLLECTOR}/private`, `${COLLECTOR}/?token=secret`, `${COLLECTOR}/#secret`, ` ${COLLECTOR}`, 'collector', 7, [COLLECTOR]).map((umamiUrl) => ({ ...good, umamiUrl }))
);
const badReceipt = fc.constantFrom<unknown>(
	null, [], 3, 'secret', {}, { cache: '' }, { cache: 'x'.repeat(4097) }, { cache: 12 }, { cache: ['secret'] }, { sessionId: 'secret' },
	{ cache: 'secret\r\nheader' }, { cache: 'secret\u0000' }, { cache: 'secret\u2603' }, { cache: ' secret' }, { beep: 'boop', cache: '' }
);

test('settings that cannot be fetched or trusted send nothing, are reported once, and are forgotten', async () => {
	const broken = fc.oneof(transport.map((mode) => failing(mode)), badSettings.map((body): Reply => async () => Response.json(body)));
	await fc.assert(
		fc.asyncProperty(fc.boolean(), broken, broken, async (measuredBefore, first, second) => {
			const world = browser();
			const client = world.client();
			if (measuredBefore) await world.view(client);
			const before = world.sent().length;
			for (const [path, reply] of [['/pricing', first], ['/blogs/', second]] as const) {
				world.configure = reply;
				world.go(path);
				await expect(world.view(client)).rejects.toThrow(UNAVAILABLE);
				expect(await client.click('source_click', 'nav')).toBe('skipped');
			}
			expect(world.sent()).toHaveLength(before);
			expect(world.failure).toHaveBeenCalled();
			expect(world.reports().map((request) => [request.url, request.options.body])).toEqual([[`${ORIGIN}/api/analytics?hostname=${HOST}`, undefined]]);
			expect(logs()).not.toContain('secret');
			expect(logs()).not.toContain('reporting failed');
			world.configure = async () => Response.json(good);
			world.go('/privacy');
			expect(await world.view(client)).toBe('sent');
			expect(world.lastCache()).toBeUndefined();
			vi.unstubAllGlobals();
		}),
		{ numRuns: 200 }
	);
});

test('settings are honoured for a site name of up to 100 characters and refused beyond', async () => {
	const length = fc.oneof(fc.integer({ min: 70, max: 124 }), fc.constantFrom(100, 101));
	await fc.assert(
		fc.asyncProperty(length, async (size) => {
			const hostname = `${'a'.repeat(60)}.${'b'.repeat(size - 61)}`;
			const world = browser('/', '', 'none', `https://${hostname}`);
			world.configure = async () => Response.json({ ...good, hostname });
			const view = world.view(world.client());
			if (size <= 100) expect(await view).toBe('sent');
			else await expect(view).rejects.toThrow(UNAVAILABLE);
			vi.unstubAllGlobals();
		})
	);
});

test('a collector that fails or answers nonsense is reported once, never retried, and its answer is not kept', async () => {
	const broken = fc.oneof(transport.map((mode) => failing(mode, { cache: 'secret' })), badReceipt.map((body): Reply => async () => Response.json(body)));
	const longest = 'x'.repeat(4096);
	await fc.assert(
		fc.asyncProperty(broken, broken, async (first, second) => {
			const world = browser();
			const client = world.client();
			world.collect = async () => Response.json({ cache: longest });
			expect(await world.view(client)).toBe('sent');
			for (const [path, reply] of [['/pricing', first], ['/blogs/', second]] as const) {
				world.collect = reply;
				world.go(path);
				await expect(world.view(client)).rejects.toThrow(UNAVAILABLE);
				expect(await world.view(client)).toBe('skipped');
			}
			expect(world.sent()).toHaveLength(3);
			expect(world.failure).toHaveBeenCalledTimes(2);
			expect(world.reports()).toHaveLength(1);
			expect(logs()).not.toContain('secret');
			// A collector that declines a visitor it takes for a bot is not a failure.
			world.collect = async () => Response.json({ beep: 'boop' });
			world.go('/privacy');
			expect(await world.view(client)).toBe('skipped');
			expect(world.lastCache()).toBe(longest);
			expect(world.failure).toHaveBeenCalledTimes(2);
			vi.unstubAllGlobals();
		}),
		{ numRuns: 200 }
	);
});

test('a report that the server cannot take is logged and the original failure still reaches the caller', async () => {
	await fc.assert(
		fc.asyncProperty(transport.filter((mode) => mode !== 'not-json'), async (mode) => {
			const world = browser();
			world.collect = failing('status', { cache: 'secret' });
			const original = fetch;
			vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) =>
				wentTo(url, ORIGIN) && options.method === 'POST' ? failing(mode)({ url, options }) : original(url, options)));
			await expect(world.view(world.client())).rejects.toThrow(UNAVAILABLE);
			expect(logs()).toContain('reporting failed');
			expect(logs()).not.toContain('secret');
			vi.unstubAllGlobals();
		})
	);
});

/** A promise settled from outside. */
function held() {
	let settle!: (response: Response) => void;
	const reply = new Promise<Response>((resolve) => { settle = resolve; });
	return { reply, settle };
}

test('whatever order answers arrive in, the next send carries the cache of the latest send that succeeded under the same settings', async () => {
	const outcomes = fc.array(fc.constantFrom('ok', 'failed', 'bot'), { minLength: 1, maxLength: 5 });
	await fc.assert(
		fc.asyncProperty(outcomes, fc.constantFrom('same', 'changed', 'changed-bot'), fc.scheduler(), async (list, settings, scheduler) => {
			const world = browser();
			const client = world.client();
			world.collect = async () => Response.json({ cache: 'first' });
			await world.view(client);
			let i = 0;
			world.collect = () => {
				const index = i++;
				return scheduler.schedule(
					Promise.resolve(
						list[index] === 'failed' ? new Response(null, { status: 500 }) : Response.json(list[index] === 'bot' ? { beep: 'boop' } : { cache: `click-${index}` })
					)
				);
			};
			const clicks = list.map(() => client.click('source_click', 'nav').catch(() => 'failed'));
			let expected: string | undefined = 'first';
			list.forEach((outcome, index) => {
				if (outcome === 'ok') expected = `click-${index}`;
			});
			if (settings !== 'same') {
				world.configure = async () => Response.json(SETTINGS.otherSite);
				world.collect = async () => Response.json(settings === 'changed' ? { cache: 'new-settings' } : { beep: 'boop' });
				world.go('/pricing');
				await world.view(client);
				expected = settings === 'changed' ? 'new-settings' : undefined;
			}
			await scheduler.waitAll();
			expect(await Promise.all(clicks)).toEqual(list.map((outcome) => ({ ok: 'sent', failed: 'failed', bot: 'skipped' })[outcome]));
			world.collect = async () => Response.json({ cache: 'last' });
			await client.click('source_click', 'nav');
			expect(world.lastCache()).toBe(expected);
			vi.unstubAllGlobals();
		}),
		{ numRuns: 200 }
	);
});

test('clicks made while the settings load wait for them, up to 32 and five seconds, and keep the page they happened on', async () => {
	const clickCount = fc.oneof(fc.integer({ min: 1, max: 40 }), fc.constantFrom(31, 32, 33));
	const wait = fc.oneof(fc.integer({ min: 0, max: 8000 }), fc.constantFrom(4999, 5000));
	const outcome = fc.constantFrom('on', 'off', 'otherHost', 'failed', 'stopped');
	await fc.assert(
		fc.asyncProperty(clickCount, wait, outcome, fc.boolean(), async (count, delay, settings, movedOn) => {
			vi.useFakeTimers();
			const world = browser();
			const client = world.client();
			const settingsReply = held();
			world.configure = () => settingsReply.reply;
			const firstView = new AbortController();
			const first = world.view(client, firstView.signal).catch(() => 'failed');
			const results: string[] = [];
			expect(await client.click('login' as MarketingEvent, 'nav')).toBe('skipped');
			const clicks = Array.from({ length: count }, (_, index) =>
				client.click('source_click', 'nav').then((result) => { results[index] = result; }, () => { results[index] = 'refused'; })
			);
			await vi.advanceTimersByTimeAsync(delay);
			const kept = Math.min(count, 32);
			const expired = delay >= 5000;
			expect(results.filter(Boolean)).toHaveLength(count - kept + (expired ? kept : 0));
			expect(world.sent()).toEqual([]);

			const answer = settings === 'failed' ? new Response(null, { status: 503 }) : Response.json(settings === 'off' ? null : settings === 'otherHost' ? SETTINGS.otherHost : good);
			const sends = (settings === 'on' || (movedOn && settings !== 'stopped')) && !expired;
			if (settings === 'stopped') client.stop();
			else if (movedOn) {
				// The first load is cancelled and a later page brings its own settings.
				firstView.abort();
				world.configure = async () => answer;
				world.go('/pricing');
				const [later] = await Promise.allSettled([world.view(client)]);
				expect(later.status === 'fulfilled' ? later.value : 'failed').toBe(settings === 'failed' ? 'failed' : settings === 'on' ? 'sent' : 'skipped');
			}
			settingsReply.settle(movedOn && settings !== 'stopped' ? Response.json(good) : answer);
			await first;
			await Promise.all(clicks);

			const released = sends && (settings === 'on');
			expect(results).toEqual(Array.from({ length: count }, (_, index) => (index >= kept ? 'refused' : released ? 'sent' : 'skipped')));
			const clicked = world.sent().filter((request) => request.payload.name);
			expect(clicked).toHaveLength(released ? kept : 0);
			for (const request of clicked) expect(request.payload).toMatchObject({ url: '/', name: 'source_click', data: { placement: 'nav' } });
			// A later load with good settings releases nothing a second time, and nothing that was dropped.
			world.configure = async () => Response.json(good);
			world.go('/privacy');
			await world.view(client);
			expect(world.sent().filter((request) => request.payload.name)).toHaveLength(clicked.length);
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}),
		{ numRuns: 200 }
	);
});

test('stopping cancels what is loading, but not a click already on its way', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('/login', '/consent?state=secret'), fc.boolean(), async (away, fails) => {
			const world = browser();
			const loading = world.client();
			const settings = held();
			let signal: AbortSignal | undefined;
			world.configure = (request) => {
				signal = request.options.signal!;
				return settings.reply;
			};
			const view = world.view(loading);
			loading.stop();
			expect(signal!.aborted).toBe(true);
			settings.settle(Response.json(good));
			expect(await view).toBe('skipped');
			expect(world.sent()).toEqual([]);

			world.configure = async () => Response.json(good);
			const client = world.client();
			await world.view(client);
			const receipt = held();
			world.collect = () => receipt.reply;
			const click = client.click('connect_click', 'hero');
			world.go(away);
			client.stop();
			const request = world.sent().at(-1)!;
			expect(request.payload).toMatchObject({ url: '/', name: 'connect_click' });
			expect(request.options.signal!.aborted).toBe(false);
			receipt.settle(fails ? new Response(null, { status: 500 }) : Response.json({ cache: 'late' }));
			if (fails) await expect(click).rejects.toThrow(UNAVAILABLE);
			else expect(await click).toBe('sent');
			world.go('/');
			expect(await world.view(client)).toBe('skipped');
			expect(world.sent()).toHaveLength(2);
			expect(world.failure).not.toHaveBeenCalled();
			vi.unstubAllGlobals();
		})
	);
});

test('a pageview the caller cancels is skipped without being treated as a failure', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('before', 'settings', 'send'), async (when) => {
			const world = browser();
			const client = world.client();
			const caller = new AbortController();
			const cancel = (request: Request) => {
				caller.abort();
				expect(request.options.signal!.aborted).toBe(true);
				return Promise.reject(new DOMException('Aborted', 'AbortError'));
			};
			if (when === 'before') caller.abort();
			if (when === 'settings') world.configure = cancel;
			if (when === 'send') world.collect = cancel;
			expect(await world.view(client, caller.signal)).toBe('skipped');
			expect(world.requests).toHaveLength({ before: 0, settings: 1, send: 2 }[when]!);
			expect(world.failure).not.toHaveBeenCalled();
			vi.unstubAllGlobals();
		})
	);
});

test('storage that cannot be read or written stops measurement, says so once, and keeps its details to itself', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('read', 'write'), place, async (broken, start) => {
			const world = browser(start.path);
			const fail = () => {
				throw new Error('secret storage details');
			};
			if (broken === 'read') world.window.localStorage.getItem = fail;
			const client = world.client();
			if (broken === 'write') {
				await world.view(client);
				world.listeners.push(() => client.preferenceChanged());
				world.window.localStorage.setItem = fail;
				expect(() => setAnalyticsOptOut(true)).toThrow('preference is unavailable');
				// The client hears of it at once, not at its next action.
				await vi.waitFor(() => expect(world.reports()).toHaveLength(start.url === null ? 0 : 1));
				world.window.localStorage.setItem = () => {};
				expect(() => getAnalyticsOptOut()).toThrow('preference is unavailable');
			}
			const before = world.sent().length;
			world.go('/privacy');
			expect(await world.view(client)).toBe('skipped');
			expect(await client.click('connect_click', 'hero')).toBe('skipped');
			await vi.waitFor(() => expect(world.reports()).toHaveLength(start.url === null ? 0 : 1));
			expect(world.failure).toHaveBeenCalledTimes(start.url === null ? 0 : 1);
			expect(world.sent()).toHaveLength(before);
			expect(logs()).not.toContain('secret');
			vi.unstubAllGlobals();
		})
	);
});

test('the preference is the one opt-out key, read back as last set and announced on each change', () => {
	fc.assert(
		fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), (choices) => {
			const world = browser();
			expect(getAnalyticsOptOut()).toBe(false);
			for (const [index, disabled] of choices.entries()) {
				setAnalyticsOptOut(disabled);
				expect(getAnalyticsOptOut()).toBe(disabled);
				expect([...world.storage]).toEqual(disabled ? [[OPT_OUT_KEY, '1']] : []);
				expect(world.events).toHaveLength(index + 1);
			}
			vi.unstubAllGlobals();
		})
	);
});

test('a link activation is read from its two markers alone, for a primary or middle click only', () => {
	// Weighted towards the two activations that count, on a link that names a reviewed pair.
	const activation = fc.oneof({ arbitrary: fc.constantFrom('click', 'auxclick'), weight: 4 }, { arbitrary: fc.constantFrom('contextmenu', 'keydown'), weight: 1 });
	const button = fc.oneof({ arbitrary: fc.constantFrom(0, 1), weight: 4 }, { arbitrary: fc.integer({ min: 2, max: 4 }), weight: 1 });
	const pair = fc.oneof({ arbitrary: fc.constantFrom(['connect_click', 'hero'], ['source_click', 'nav']), weight: 2 }, { arbitrary: fc.tuple(fc.constantFrom(...PAIRS), fc.constantFrom(...SPOTS)), weight: 1 });
	const target = fc.oneof({ arbitrary: fc.constant('link'), weight: 4 }, { arbitrary: fc.constantFrom('no-link', 'not-element'), weight: 1 });
	fc.assert(
		fc.property(activation, button, pair, target, (type, pressed, [name, placement], on) => {
			class Marker {
				closest(selector: string) {
					expect(selector).toBe('a[data-moderaty-event][data-moderaty-placement]');
					return on === 'link' ? this : null;
				}
				getAttribute(attribute: string) {
					return attribute === 'data-moderaty-event' ? name : attribute === 'data-moderaty-placement' ? placement : null;
				}
				get textContent(): string { throw new Error('page text must not be read'); }
				get href(): string { throw new Error('the destination must not be read'); }
			}
			vi.stubGlobal('Element', Marker);
			const event = { type, button: pressed, target: on === 'not-element' ? {} : new Marker() } as unknown as MouseEvent;
			const activates = (type === 'click' && pressed === 0) || (type === 'auxclick' && pressed === 1);
			expect(readMarketingClick(event)).toStrictEqual(activates && on === 'link' ? parseMarketingClick(name, placement) : null);
			vi.unstubAllGlobals();
		}),
		{ numRuns: 500 }
	);
});
