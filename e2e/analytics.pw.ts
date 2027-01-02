import type { Browser, Page, Request, Route } from '@playwright/test';
import fc from 'fast-check';
import { test, expect, type Server } from './support/built-site';

// Audience measurement in a real browser against the production build. Every request that would leave the site is intercepted.

const COLLECTOR = 'https://collector.example';
const WEBSITE = '11111111-2222-4333-8444-555555555555';
const ENABLED = {
	ANALYTICS_ENABLED: 'true', UMAMI_URL: COLLECTOR, UMAMI_WEBSITE_ID: WEBSITE,
	ANALYTICS_ALLOWED_HOSTNAMES: 'localhost,127.0.0.1',
	// The server takes its own origin from Host; this header tells it the browser came over plain http.
	PROTOCOL_HEADER: 'x-forwarded-proto'
};
const UNAVAILABLE = 'Optional usage measurement is unavailable.';
const PAGES = ['/', '/pricing', '/privacy', '/terms', '/dpa', '/blogs/'] as const;
const pathArb = fc.constantFrom(...PAGES);

type Event = { payload: { url: string; name?: string; referrer: string; title: string; data?: { placement: string } } & Record<string, unknown>; headers: Record<string, string> };
type Visit = {
	page: Page; second: () => Promise<Page>; events: Event[]; asked: Request[]; reports: Request[];
	errors: string[]; foreign: string[];
};

const localName = (url: string) => url.replace('127.0.0.1', 'localhost');

/** A fresh browser on the site: what it sends to the collector and asks the site about measurement is recorded. */
async function visit(browser: Browser, site: string, check: (visit: Visit) => Promise<void>, collector: (route: Route, sent: number) => Promise<void> = (route) => accept(route)) {
	const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, extraHTTPHeaders: { 'x-forwarded-proto': 'http' } });
	const events: Event[] = [];
	const asked: Request[] = [];
	const reports: Request[] = [];
	const errors: string[] = [];
	const foreign: string[] = [];
	await context.route('**/*', async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin === COLLECTOR) {
			if (request.method() === 'POST') events.push({ payload: request.postDataJSON().payload, headers: await request.allHeaders() });
			return collector(route, events.length);
		}
		if (url.port !== new URL(site).port) {
			foreign.push(url.href);
			return route.abort();
		}
		if (url.pathname === '/api/analytics') (request.method() === 'POST' ? reports : asked).push(request);
		return route.continue();
	});
	const open = async () => {
		const page = await context.newPage();
		page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
		return page;
	};
	try {
		await check({ page: await open(), second: open, events, asked, reports, errors, foreign });
		expect(foreign.filter((url) => /google|doubleclick|gstatic/.test(url))).toEqual([]);
	} finally {
		await context.close();
	}
}

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,x-umami-cache', 'access-control-allow-methods': 'POST,OPTIONS' };
const accept = (route: Route) => route.fulfill({ status: 200, json: { cache: 'browser-cache' }, headers: cors });
const refuse = (route: Route) => route.fulfill({ status: 500, json: { private: 'synthetic-private-response' }, headers: cors });

/** Waits until the page has its handlers: the preference button is live, or says why it cannot be. */
const ready = (page: Page) =>
	page.waitForFunction(() => document.querySelector<HTMLButtonElement>('.measurement-preference button')?.disabled === false || document.querySelector('.measurement-preference [role=status]') !== null);

/** Long enough for a request that was going to be sent to have been sent. */
const quiet = (page: Page) => page.waitForTimeout(250);

const pageviews = (events: Event[]) => events.filter((event) => !event.payload.name).map((event) => event.payload);
const clicks = (events: Event[]) => events.filter((event) => event.payload.name).map((event) => event.payload);
const marked = (page: Page, name: string, placement: string) => page.locator(`a[data-moderaty-event="${name}"][data-moderaty-placement="${placement}"]`).first();

/** Follows a link and waits for the new address. */
async function follow(page: Page, name: string, placement: string, path: string) {
	await marked(page, name, placement).click();
	await page.waitForURL(`**${path}`);
}

const SIGNALS = {
	'Do Not Track': "Object.defineProperty(navigator, 'doNotTrack', { get: () => '1' })",
	'Global Privacy Control': "Object.defineProperty(navigator, 'globalPrivacyControl', { get: () => true })",
	'a stored opt-out': "localStorage.setItem('moderaty.analytics.optOut', '1')",
	'storage that fails': "Object.defineProperty(window, 'localStorage', { get: () => { throw new Error('synthetic-private-storage'); } })"
};

test('a browser that opts out, signals privacy or cannot keep the choice sends nothing', async ({ browser, serve }) => {
	test.setTimeout(900_000);
	const server = await serve(ENABLED);
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...(Object.keys(SIGNALS) as (keyof typeof SIGNALS)[])), pathArb, async (signal, path) => {
			await visit(browser, server.url, async ({ page, events, asked, reports, errors }) => {
				await page.addInitScript(SIGNALS[signal]);
				await page.goto(localName(server.url) + path);
				await ready(page);
				await quiet(page);
				expect(events, signal).toEqual([]);
				expect(asked, signal).toEqual([]);
				if (signal === 'storage that fails') {
					await expect.poll(() => reports.length).toBe(1);
					expect(reports[0]?.postData()).toBeNull();
					expect((await reports[0]!.allHeaders()).referer).toBeUndefined();
					await expect(page.locator('.analytics-status')).toHaveText(UNAVAILABLE);
					expect(errors.join('\n')).not.toContain('synthetic-private-storage');
				} else expect(reports, signal).toEqual([]);
			});
		}),
		{ numRuns: 100 }
	);
});

test('a server that is off, lists another host, is misconfigured or answers for another host makes the browser send nothing', async ({ browser, serve }) => {
	test.setTimeout(900_000);
	const servers: Record<'unset' | 'off' | 'other host' | 'misconfigured' | 'copied', Server> = {
		unset: await serve({ PROTOCOL_HEADER: 'x-forwarded-proto' }),
		off: await serve({ ...ENABLED, ANALYTICS_ENABLED: 'false' }),
		'other host': await serve({ ...ENABLED, ANALYTICS_ALLOWED_HOSTNAMES: 'unapproved.example' }),
		misconfigured: await serve({ ...ENABLED, UMAMI_WEBSITE_ID: 'invalid' }),
		copied: await serve(ENABLED)
	};
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...(Object.keys(servers) as (keyof typeof servers)[])), pathArb, fc.constantFrom('localhost', '127.0.0.1'), async (kind, path, host) => {
			const server = servers[kind];
			await visit(browser, server.url, async ({ page, events }) => {
				// Settings approved for one host, handed to a browser on the other.
				const approved = host === 'localhost' ? '127.0.0.1' : 'localhost';
				if (kind === 'copied') await page.route('**/api/analytics?*', (route) => route.fulfill({ json: { umamiUrl: COLLECTOR, websiteId: WEBSITE, hostname: approved } }));
				await page.goto(server.url.replace('127.0.0.1', host) + path);
				await ready(page);
				await quiet(page);
				expect(events, `${kind} on ${host}`).toEqual([]);
				if (kind === 'misconfigured') {
					await expect(page.locator('.analytics-status')).toHaveText(UNAVAILABLE);
					await expect.poll(() => server.output()).toContain('analytics configuration failed:');
				} else await expect(page.locator('.analytics-status')).toHaveCount(0);
			});
		}),
		{ numRuns: 100 }
	);
});

const SENSITIVE = ['code', 'state', 'token', 'access_token', 'refresh_token', 'id_token', 'email', 'invite', 'session', 'password', 'reset', 'verification'];
/** A parameter name in any casing, with any of its letters percent-encoded. */
const writtenArb = fc.constantFrom(...SENSITIVE).chain((key) =>
	fc.array(fc.tuple(fc.boolean(), fc.boolean()), { minLength: key.length, maxLength: key.length }).map((ways) =>
		[...key].map((letter, index) => {
			const [upper, encoded] = ways[index] ?? [false, false];
			const cased = upper ? letter.toUpperCase() : letter;
			return encoded ? `%${cased.charCodeAt(0).toString(16)}` : cased;
		}).join('')
	)
);

test('a document opened with a credential in its address never measures, even after moving on', async ({ browser, serve }) => {
	test.setTimeout(900_000);
	const server = await serve(ENABLED);
	await fc.assert(
		fc.asyncProperty(writtenArb, fc.stringMatching(/^[a-z0-9]{4,12}$/), async (key, secret) => {
			await visit(browser, server.url, async ({ page, events, asked }) => {
				await page.goto(`${localName(server.url)}/?${key}=${secret}`);
				await ready(page);
				await follow(page, 'pricing_click', 'nav', '/pricing');
				await quiet(page);
				expect(events, key).toEqual([]);
				expect(asked, key).toEqual([]);
			});
		}),
		{ numRuns: 100 }
	);
});

// Parameters that must be dropped: unreviewed campaign values and anything that is not a campaign.
const junkArb = fc.uniqueArray(
	fc.tuple(fc.constantFrom('utm_campaign', 'utm_term', 'utm_content', 'gclid', 'ref', 'q'), fc.stringMatching(/^zz[a-z0-9]{4,8}$/)),
	{ selector: ([key]) => key, maxLength: 3 }
);
const campaignArb = fc.record({
	source: fc.option(fc.constantFrom('google', 'youtube', 'instagram', 'facebook', 'linkedin', 'newsletter'), { nil: undefined }),
	medium: fc.option(fc.constantFrom('organic', 'social', 'cpc', 'email', 'referral'), { nil: undefined }),
	junk: junkArb
});
type Campaign = { source?: string; medium?: string; junk: [string, string][] };

/** The address as visited, and the address that may be measured. */
function addresses({ source, medium, junk }: Campaign) {
	const kept: [string, string][] = [];
	if (source) kept.push(['utm_source', source]);
	if (medium) kept.push(['utm_medium', medium]);
	const query = (pairs: [string, string][]) => (pairs.length ? `?${new URLSearchParams(pairs)}` : '');
	return { visited: `/${query([...junk, ...kept.toReversed()])}`, measured: `/${query(kept)}` };
}

type Step = 'hash' | 'pricing' | 'back' | 'source with Control' | 'source with the middle button' | 'login';
const stepArb = fc.array(fc.constantFrom<Step>('hash', 'pricing', 'back', 'source with Control', 'source with the middle button', 'login'), { minLength: 1, maxLength: 5 });

test('each public page is counted once as it is reached, with only its campaign and the referrer\'s origin, until a private page ends it', async ({ browser, serve }) => {
	test.setTimeout(900_000);
	const server = await serve(ENABLED);
	await fc.assert(
		fc.asyncProperty(campaignArb, fc.stringMatching(/^[a-z]{3,10}$/), stepArb, async (campaign, from, steps) => {
			await visit(browser, server.url, async ({ page, events, errors }) => {
				const site = localName(server.url);
				const { visited, measured } = addresses(campaign);
				const referrer = `https://${from}.example`;
				const common = { website: WEBSITE, hostname: 'localhost' };
				const home = { ...common, url: measured, title: 'Home' };
				const views: object[] = [{ ...home, referrer }];
				const sent: object[] = [];
				await page.goto(site + visited, { referer: `${referrer}/private?email=zzsecret` });
				await ready(page);
				await expect.poll(() => pageviews(events).length).toBe(1);
				await page.evaluate(() => Object.assign(window, { stayed: true }));

				let at: 'home' | 'pricing' | 'private' = 'home';
				for (const step of steps) {
					if (at === 'private') break;
					if (step === 'hash' && at === 'home') {
						await page.locator('a[href="#main-content"]').focus();
						await page.keyboard.press('Enter');
					} else if (step === 'pricing' && at === 'home') {
						await follow(page, 'pricing_click', 'nav', '/pricing');
						sent.push({ ...home, referrer, name: 'pricing_click', data: { placement: 'nav' } });
						views.push({ ...common, url: '/pricing', title: 'Pricing', referrer: '' });
						at = 'pricing';
					} else if (step === 'back' && at === 'pricing') {
						await page.goBack();
						views.push({ ...home, referrer: '' });
						at = 'home';
					} else if (step.startsWith('source') && at === 'home') {
						await marked(page, 'source_click', 'nav').click(step === 'source with Control' ? { modifiers: ['Control'] } : { button: 'middle' });
						sent.push({ ...home, referrer, name: 'source_click', data: { placement: 'nav' } });
					} else if (step === 'login' && at === 'home') {
						await follow(page, 'connect_click', 'hero', '/login');
						sent.push({ ...home, referrer, name: 'connect_click', data: { placement: 'hero' } });
						at = 'private';
					}
					await expect.poll(() => pageviews(events).length).toBe(views.length);
					await expect.poll(() => clicks(events).length).toBe(sent.length);
				}
				// A private page ends it for good: going back and forward again adds nothing.
				if (at === 'private') {
					await page.goBack();
					await ready(page);
					await page.goForward();
					await page.goBack();
					await ready(page);
				} else expect(await page.evaluate(() => 'stayed' in window), 'moved without reloading').toBe(true);
				await quiet(page);
				expect(pageviews(events)).toEqual(views);
				expect(clicks(events)).toEqual(sent);
				for (const [index, { headers }] of events.entries()) {
					expect(headers.referer).toBeUndefined();
					expect(headers.cookie).toBeUndefined();
					if (index === 0) expect(headers['x-umami-cache']).toBeUndefined();
				}
				const sentText = JSON.stringify(events.map((event) => event.payload));
				for (const secret of ['zzsecret', ...campaign.junk.map(([, value]) => value)]) expect(sentText).not.toContain(secret);
				expect(errors).toEqual([]);
				expect(await page.evaluate(() => typeof (window as { dataLayer?: unknown }).dataLayer)).toBe('undefined');
				await expect(page.locator('script[src*="collector"], script[src*="google"], iframe[src*="google"]')).toHaveCount(0);
			});
		}),
		{ numRuns: 100 }
	);
});

const meanwhileArb = fc.oneof(
	fc.record({ kind: fc.constant('same page' as const), hash: fc.stringMatching(/^[a-z]{1,6}$/), junk: junkArb }),
	fc.record({ kind: fc.constant('public click' as const) }),
	fc.record({ kind: fc.constant('private page' as const) })
);

test('settings that arrive late count the page the visitor is on, and a click made while waiting keeps its own page', async ({ browser, serve }) => {
	test.setTimeout(900_000);
	const server = await serve(ENABLED);
	await fc.assert(
		fc.asyncProperty(campaignArb, meanwhileArb, async (campaign, meanwhile) => {
			await visit(browser, server.url, async ({ page, events }) => {
				const site = localName(server.url);
				const { visited, measured } = addresses(campaign);
				const held: Route[] = [];
				await page.route('**/api/analytics?*', (route) => { held.push(route); });
				const release = (route: Route) => route.fulfill({ json: { umamiUrl: COLLECTOR, websiteId: WEBSITE, hostname: 'localhost' } });
				await page.goto(site + visited);
				await ready(page);
				await expect.poll(() => held.length).toBe(1);

				if (meanwhile.kind === 'same page') {
					// The same page to measurement: its campaign, plus things that are dropped.
					const extra = meanwhile.junk.length ? `${measured.includes('?') ? '&' : '?'}${new URLSearchParams(meanwhile.junk)}` : '';
					const destination = `${measured}${extra}#${meanwhile.hash}`;
					await page.evaluate((href) => { const link = Object.assign(document.createElement('a'), { href, id: 'same-page', textContent: 'Same page' }); document.body.append(link); }, destination);
					await page.locator('#same-page').click();
					await page.waitForURL(site + destination);
					await quiet(page);
					expect(held, 'asked once').toHaveLength(1);
					await release(held[0]!);
					await expect.poll(() => pageviews(events).length).toBe(1);
					expect(pageviews(events)[0]?.url).toBe(measured);
				} else if (meanwhile.kind === 'public click') {
					await follow(page, 'pricing_click', 'nav', '/pricing');
					await expect.poll(() => held.length).toBe(2);
					await release(held[1]!);
					await expect.poll(() => events.length).toBe(2);
					expect(pageviews(events).map((view) => view.url)).toEqual(['/pricing']);
					expect(clicks(events)).toEqual([{ website: WEBSITE, hostname: 'localhost', url: measured, title: 'Home', referrer: '', name: 'pricing_click', data: { placement: 'nav' } }]);
				} else {
					await follow(page, 'connect_click', 'hero', '/login');
					// The settings arrive after the private page opened.
					await release(held[0]!);
					await page.goBack();
					await ready(page);
					await quiet(page);
					expect(events).toEqual([]);
				}
			});
		}),
		{ numRuns: 100 }
	);
});

test('a collector that fails says so once, without what it was sending, and a later success clears it', async ({ browser, serve }) => {
	test.setTimeout(900_000);
	const server = await serve(ENABLED);
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('every time', 'the first time'), async (fails) => {
			const collector = (route: Route, sent: number) => (fails === 'every time' || sent === 1 ? refuse(route) : accept(route));
			await visit(browser, server.url, async ({ page, events, reports, errors }) => {
				await page.goto(localName(server.url) + '/');
				await ready(page);
				await expect.poll(() => reports.length).toBe(1);
				await expect(page.locator('.analytics-status')).toHaveText(UNAVAILABLE);
				expect(reports[0]?.postData()).toBeNull();
				const headers = await reports[0]!.allHeaders();
				expect(headers.referer).toBeUndefined();
				expect(headers.cookie).toBeUndefined();
				expect(events, 'no retry').toHaveLength(1);
				await follow(page, 'pricing_click', 'nav', '/pricing');
				await expect.poll(() => pageviews(events).length).toBe(2);
				await quiet(page);
				await expect(page.locator('.analytics-status')).toHaveCount(fails === 'every time' ? 1 : 0);
				expect(reports, 'reported once').toHaveLength(1);
				expect(errors.join('\n')).not.toContain('synthetic-private-response');
			}, collector);
		}),
		{ numRuns: 100 }
	);
});

test('a success that arrives after the choice could no longer be read does not hide that', async ({ browser, serve }) => {
	test.setTimeout(900_000);
	const server = await serve(ENABLED);
	await fc.assert(
		fc.asyncProperty(pathArb, async (path) => {
			const held: Route[] = [];
			await visit(browser, server.url, async ({ page, reports }) => {
				await page.goto(localName(server.url) + path);
				await ready(page);
				await expect.poll(() => held.length).toBe(1);
				await page.evaluate(() => {
					Object.defineProperty(window, 'localStorage', { get: () => { throw new Error('synthetic-storage-error'); } });
					window.dispatchEvent(new Event('moderaty:analytics-preference'));
				});
				await expect.poll(() => reports.length).toBe(1);
				await accept(held[0]!);
				await quiet(page);
				await expect(page.locator('.analytics-status')).toHaveText(UNAVAILABLE);
			}, async (route) => { held.push(route); });
		}),
		{ numRuns: 100 }
	);
});

test('turning measurement off stops every open tab, and turning it on starts only the tab that did', async ({ browser, serve }) => {
	test.setTimeout(900_000);
	const server = await serve(ENABLED);
	const tabArb = fc.constantFrom(0, 1);
	await visit(browser, server.url, async ({ page, second, events }) => {
		const tabs = [page, await second()];
		for (const tab of tabs) {
			await tab.goto(localName(server.url) + '/');
			await ready(tab);
		}
		await expect.poll(() => events.length).toBe(2);
		// The tabs stay open from case to case, so each case carries on from wherever the last one left them.
		let blocked = false;
		const measuring = [true, true];
		const toggle = () => (blocked ? 'Allow audience measurement' : 'Disable audience measurement');
		await fc.assert(
			fc.asyncProperty(fc.array(fc.tuple(tabArb, tabArb), { minLength: 1, maxLength: 4 }), async (turns) => {
				for (const [toggled, clicked] of turns) {
					const tab = tabs[toggled]!;
					let expected = events.length;
					await tab.bringToFront();
					await tab.getByRole('button', { name: toggle() }).click();
					blocked = !blocked;
					if (blocked) measuring.fill(false);
					else {
						// Turning it on loads that tab again, which is counted with a cache of its own.
						measuring[toggled] = true;
						expected++;
						await expect.poll(() => events.length).toBe(expected);
						expect(events.at(-1)?.headers['x-umami-cache']).toBeUndefined();
						await ready(tab);
					}
					for (const other of tabs) await expect(other.getByRole('button', { name: toggle() })).toBeVisible();
					// A click that opens elsewhere: the tab stays put, and sends only while it is measuring.
					const probe = tabs[clicked]!;
					await probe.bringToFront();
					await marked(probe, 'source_click', 'nav').click({ modifiers: ['Control'] });
					if (measuring[clicked]) {
						expected++;
						await expect.poll(() => events.length).toBe(expected);
					}
					await quiet(probe);
					expect(events).toHaveLength(expected);
					for (const extra of probe.context().pages()) if (!tabs.includes(extra)) await extra.close();
				}
			}),
			{ numRuns: 100 }
		);
		expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key !== 'moderaty.analytics.optOut'))).toEqual([]);
	});
});
