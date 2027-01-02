import * as fc from 'fast-check';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { beforeEach, expect, test, vi } from 'vitest';
import type { ScheduledPage } from './scheduledPages';

const mocks = vi.hoisted(() => ({ pages: [] as unknown[], data: {} as Record<string, unknown> }));
// Starts with the real entries, which the check that runs on import needs.
vi.mock('./scheduledPages', async (original) => {
	mocks.pages.push(...(await original<typeof import('./scheduledPages')>()).SCHEDULED_PAGES);
	return { SCHEDULED_PAGES: mocks.pages };
});
vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'https://moderaty.example' } }));
vi.mock('$app/state', () => ({ page: { get data() { return mocks.data; } } }));
vi.mock('$lib/server/session', () => ({ SESSION_COOKIE: 'moderaty_session', getSessionUser: async () => null }));
vi.mock('$lib/server/migrationGuard', () => ({ assertMigrationsCurrent: async () => undefined }));
vi.mock('$lib/server/oauthState', () => ({ cookieSecure: () => true }));

import { handle } from '../../hooks.server';
import { load as layoutLoad } from '../../routes/+layout.server';
import { load as blogsLoad } from '../../routes/blogs/+page.server';
import BlogsPage from '../../routes/blogs/+page.svelte';
import { load as guidesLoad } from '../../routes/guides/+page.server';
import GuidesPage from '../../routes/guides/+page.svelte';
import { GET as llmsGet } from '../../routes/llms.txt/+server';
import { GET as sitemapGet } from '../../routes/sitemap.xml/+server';
import PageLink from '../components/PageLink.svelte';
import { assertPagesDated } from './publishing';

const DAY = 86_400_000;
// Sao Paulo has kept UTC-3 all year since 2019, so its day starts at 03:00 UTC.
const startOf = (day: string) => Date.parse(`${day}T03:00:00.000Z`);
const dayArb = fc.integer({ min: 0, max: 3650 }).map((days) => new Date(Date.UTC(2027, 0, 1) + days * DAY).toISOString().slice(0, 10));
const slugArb = fc.stringMatching(/^zq[a-z]{4,10}$/);
const pageArb: fc.Arbitrary<ScheduledPage> = fc.record({
	path: fc.tuple(fc.constantFrom('blogs', 'guides', 'help', 'compare', 'tools'), slugArb).map(([section, slug]) => `/${section}/${slug}/`),
	title: fc.stringMatching(/^[A-Z][a-z]{3,12}$/),
	description: fc.stringMatching(/^[a-z]{5,20}$/),
	publishOn: dayArb,
	listing: fc.constantFrom('blogs', 'guides', null)
});
const pagesArb = fc.uniqueArray(pageArb, { selector: (page) => page.path, minLength: 1, maxLength: 5 });
/** Distance from the start of the day: right at the boundary, or anywhere within a year. */
const offsetArb = fc.oneof(fc.integer({ min: -2, max: 2 }), fc.integer({ min: -DAY, max: DAY }), fc.integer({ min: -365 * DAY, max: 365 * DAY }));

const schedule = (pages: unknown[]) => mocks.pages.splice(0, mocks.pages.length, ...pages);
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);

vi.useFakeTimers({ toFake: ['Date'] });
beforeEach(() => schedule([]));

async function request(path: string, isDataRequest: boolean) {
	const resolve = vi.fn(async () => new Response('<title>page</title>'));
	const url = new URL(path, 'https://moderaty.example');
	const event = { cookies: { get: () => undefined, set: () => undefined }, locals: {}, url, route: { id: path.replace(/\/$/, '') }, request: new Request(url), isDataRequest };
	const response = await handle({ event, resolve } as never);
	return { status: response.status, body: await response.text(), ran: resolve.mock.calls.length > 0 };
}

/** Everywhere a visitor or crawler could meet the pages, read at the current time. */
async function surfaces() {
	const layout = (await layoutLoad({ cookies: { get: () => undefined }, request: new Request('https://moderaty.example'), url: new URL('https://moderaty.example/blogs/') } as never)) as Record<string, unknown>;
	mocks.data = layout;
	const draw = async (Page: unknown, load: unknown) =>
		hrefs(render(Page as never, { props: { data: { ...layout, siteOrigin: 'https://moderaty.example', ...(await (load as () => object)()) } } as never }).body);
	return {
		sitemap: await (await sitemapGet({} as never)).text(),
		llms: await (await llmsGet({} as never)).text(),
		blogs: await draw(BlogsPage, blogsLoad),
		guides: await draw(GuidesPage, guidesLoad)
	};
}

test('a dated page is a 404 and is named nowhere until its day starts in Sao Paulo, and is everywhere from then on', async () => {
	await fc.assert(
		fc.asyncProperty(pagesArb, fc.nat(), offsetArb, fc.boolean(), async (pages, pick, offset, isDataRequest) => {
			schedule(pages);
			const now = startOf(pages[pick % pages.length].publishOn) + offset;
			vi.setSystemTime(now);
			const { sitemap, llms, blogs, guides } = await surfaces();
			for (const { path, title, publishOn, listing } of pages) {
				const live = now >= startOf(publishOn);
				const url = `https://moderaty.example${path}`;
				const { status, body, ran } = await request(path, isDataRequest);
				expect([status, ran], path).toEqual(live ? [200, true] : [404, false]);
				if (!live) expect(body).not.toContain(title);
				expect(sitemap.includes(`<loc>${url}</loc>`)).toBe(live);
				expect(llms.includes(`[${title}](${url})`)).toBe(live);
				expect(blogs.includes(path)).toBe(live && listing === 'blogs');
				expect(guides.includes(path)).toBe(live && listing === 'guides');
				const children = createRawSnippet(() => ({ render: () => `<span>${title}</span>` }));
				const link = render(PageLink, { props: { path, children } }).body;
				expect(link).toContain(title);
				expect(hrefs(link)).toEqual(live ? [path] : []);
			}
		}),
		{ numRuns: 150 }
	);
});

test('publish dates never hide a page that has none', async () => {
	vi.setSystemTime(startOf('2027-01-01'));
	const before = await surfaces();
	const undated = [...before.sitemap.matchAll(/<loc>https:\/\/moderaty\.example([^<]*)<\/loc>/g)].map((match) => match[1]);
	expect(undated.length).toBeGreaterThan(0);
	await fc.assert(
		fc.asyncProperty(pagesArb, dayArb, fc.constantFrom(...undated), async (pages, day, path) => {
			schedule(pages);
			vi.setSystemTime(startOf(day));
			const { sitemap, llms, blogs, guides } = await surfaces();
			for (const known of undated) {
				expect(sitemap).toContain(`<loc>https://moderaty.example${known}</loc>`);
				expect(llms).toContain(`](https://moderaty.example${known})`);
			}
			expect(blogs).toEqual(expect.arrayContaining(before.blogs));
			expect(guides).toEqual(expect.arrayContaining(before.guides));
			expect((await request(path, false)).status).toBe(200);
		})
	);
});

test('the build check passes only when each public page is undated or scheduled once with a real date, and names the page at fault', () => {
	const badDate = fc.oneof(
		fc.constantFrom(undefined, null, '', '2027-02-30', '2027-13-01'),
		dayArb.map((day) => day.replaceAll('-', '/')),
		dayArb.map((day) => `${day}T00:00:00Z`),
		dayArb.map((day) => day.split('-').reverse().join('-'))
	);
	const routeOf = ({ path }: ScheduledPage) => path.replace(/\/$/, '');
	fc.assert(
		fc.property(pagesArb, fc.nat(), badDate, fc.constantFrom('missing', 'bad date', 'no route', 'already live', 'twice'), (pages, pick, date, fault) => {
			const undated = ['/', '/pricing'];
			const routes = [...undated, ...pages.map(routeOf)];
			const page = pages[pick % pages.length];
			schedule(pages);
			expect(() => assertPagesDated(routes, undated)).not.toThrow();

			if (fault === 'missing') schedule(pages.filter((other) => other !== page));
			if (fault === 'bad date') schedule(pages.map((other) => (other === page ? { ...page, publishOn: date } : other)));
			if (fault === 'twice') schedule([...pages, page]);
			const served = fault === 'no route' ? routes.filter((route) => route !== routeOf(page)) : routes;
			const live = fault === 'already live' ? [...undated, page.path] : undated;
			expect(() => assertPagesDated(served, live)).toThrow(routeOf(page));
		})
	);
});
