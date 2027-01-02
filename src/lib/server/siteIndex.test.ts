import fc from 'fast-check';
import { render } from 'svelte/server';
import { beforeAll, beforeEach, expect, test, vi } from 'vitest';

const ORIGIN = 'https://moderaty.example';
const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$app/state', () => ({
	page: { data: { locale: 'en', canonical: 'https://moderaty.example/', livePages: [] }, url: new URL('https://moderaty.example/') },
	navigating: { to: null }
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock('$lib/tools/ruleTester.worker?worker', () => ({ default: class {} }));

import { GET as llmsGet } from '../../routes/llms.txt/+server';
import { GET as robotsGet } from '../../routes/robots.txt/+server';
import { GET as sitemapGet } from '../../routes/sitemap.xml/+server';
import { canonicalUrl, isNoIndexRoute, llmsTxt, PUBLIC_BLOG_ROUTE_IDS, PUBLIC_PAGES, robotsTxt, sitemapXml } from './siteIndex';
import './testarbitraries';

// Late enough that every dated page is live, so PUBLIC_PAGES is the whole list.
vi.useFakeTimers({ toFake: ['Date'], now: new Date('2999-01-01T12:00:00Z') });

const routeId = (file: string) => file.replace('../../routes', '').replace(/\/\+[^/]*$/, '') || '/';
const pageSources = Object.fromEntries(
	Object.entries(import.meta.glob('../../routes/**/+page*.svelte', { query: '?raw', import: 'default', eager: true }) as Record<string, string>).map(([file, source]) => [routeId(file), { file, source }])
);
const PAGE_ROUTES = Object.keys(pageSources);
const ENDPOINT_ROUTES = Object.keys(import.meta.glob('../../routes/**/+server.ts')).map(routeId);
/** Files that crawlers and mail servers read, so they are neither pages nor private. */
const PUBLISHED_FILES = ['/robots.txt', '/sitemap.xml', '/llms.txt', '/.well-known/mta-sts.txt'];
/** The calculator's old address: it still works, and names the calculator as the page to index. */
const RETIRED_PAGE = '/tools/youtube-income-estimator';

const withoutSlash = (path: string) => (path === '/' ? path : path.replace(/\/$/, ''));
const PUBLIC_ROUTES = PUBLIC_PAGES.map(withoutSlash);

/** All of the items, in any order. */
const anyOrder = <T>(items: T[]) => fc.shuffledSubarray(items, { minLength: items.length, maxLength: items.length });
const labelArb = fc.stringMatching(/^[a-z]([a-z0-9]{0,8}[a-z0-9])?$/);
/** An address the operator may set, in any spelling, with the origin it stands for. */
const siteArb = fc
	.record({ scheme: fc.constantFrom('http', 'https'), name: labelArb, port: fc.constantFrom('', ':8080'), slash: fc.constantFrom('', '/'), capitals: fc.boolean() })
	.map(({ scheme, name, port, slash, capitals }) => {
		const origin = `${scheme}://${name}.example${port}`;
		return { origin, setting: (capitals ? origin.toUpperCase() : origin) + slash };
	});

const BUILDERS = [robotsTxt, sitemapXml, llmsTxt, () => canonicalUrl('/pricing')];
const locations = (xml: string) => [...xml.matchAll(/<url><loc>([^<]*)<\/loc><\/url>/g)].map(([, url]) => url);
/** The paths the sitemap lists: one for every public page. */
function sitemapPaths() {
	const paths = locations(sitemapXml()).map((url) => url.slice(ORIGIN.length));
	expect(paths).toHaveLength(PUBLIC_PAGES.length);
	return paths;
}
const links = (markdown: string) => [...markdown.matchAll(/^- \[([^\]]+)\]\(([^)]+)\)/gm)].map(([, name, url]) => ({ name, url }));

beforeEach(() => {
	mocks.env.APP_URL = ORIGIN;
});

test('the sitemap lists every public page once, under the configured address', () => {
	fc.assert(
		fc.property(siteArb, ({ origin, setting }) => {
			mocks.env.APP_URL = setting;
			const xml = sitemapXml();
			expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')).toBe(true);
			expect(xml.trimEnd().endsWith('</urlset>')).toBe(true);
			expect(locations(xml)).toEqual(PUBLIC_PAGES.map((path) => origin + path));
			expect(new Set(PUBLIC_ROUTES).size).toBe(PUBLIC_PAGES.length);
		})
	);
});

test('llms.txt and robots.txt point only at pages and files of the configured address', () => {
	fc.assert(
		fc.property(siteArb, ({ origin, setting }) => {
			mocks.env.APP_URL = setting;
			const listed = links(llmsTxt());
			const files = ['/sitemap.xml', '/robots.txt'].map((file) => origin + file);
			// Every public page is listed once, and nothing else is.
			expect(listed.map(({ url }) => url).sort()).toEqual([...locations(sitemapXml()), ...files].sort());
			for (const { name } of listed) expect(name.trim()).not.toBe('');
			expect(llmsTxt().match(/https?:\/\/[^)\s]+/g)).toHaveLength(listed.length);
			// Only endpoints are barred: a barred page could never show its noindex header.
			expect(robotsTxt().split('\n')).toEqual(['User-agent: *', 'Disallow: /api/', '', `Sitemap: ${origin}/sitemap.xml`, '']);
			// A title, a quoted summary, then sections of one heading and one list of links.
			const [title, summary, ...sections] = llmsTxt().trimEnd().split('\n\n');
			expect(title).toMatch(/^# \S.*$/);
			for (const line of summary.split('\n')) expect(line).toMatch(/^> \S/);
			expect(sections.length % 2).toBe(0);
			sections.forEach((section, index) => {
				if (index % 2 === 0) expect(section).toMatch(/^## \S.*$/);
				else for (const line of section.split('\n')) expect(line).toMatch(/^- \[/);
			});
		})
	);
});

test('an address that is missing or is more than an origin stops every builder, and the error never shows it', () => {
	const spoiledArb = fc
		.tuple(labelArb, fc.stringMatching(/^[a-z]{12}$/))
		.chain(([name, secret]) =>
			fc.constantFrom(`https://${name}:${secret}@${name}.example`, `https://${secret}@${name}.example`, `https://${name}.example/${secret}`, `https://${name}.example?${secret}`, `https://${name}.example/?`, `https://${name}.example#${secret}`, `https://${name}.example#`, `ftp://${secret}.example`, `file:///${secret}`, `https://[${secret}`, secret)
				.map((setting) => ({ setting, secret }))
		);
	fc.assert(
		fc.property(fc.oneof(spoiledArb, fc.constantFrom(undefined, '').map((setting) => ({ setting, secret: null }))), ({ setting, secret }) => {
			mocks.env.APP_URL = setting;
			for (const build of BUILDERS) {
				let thrown: unknown;
				try {
					build();
				} catch (cause) {
					thrown = cause;
				}
				expect(thrown).toMatchObject({ status: 500, body: { message: expect.stringMatching(setting ? /^APP_URL is not configured as a valid/ : /^APP_URL is not configured$/) } });
				if (secret) expect(JSON.stringify(thrown)).not.toContain(secret);
			}
		})
	);
});

test('each file is served as what it is, with the built text', async () => {
	const served = [
		{ get: sitemapGet, build: sitemapXml, type: 'application/xml' },
		{ get: robotsGet, build: robotsTxt, type: 'text/plain' },
		{ get: llmsGet, build: llmsTxt, type: 'text/plain' }
	];
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...served), siteArb, async ({ get, build, type }, { setting }) => {
			mocks.env.APP_URL = setting;
			const response = await get({} as never);
			expect([response.status, response.headers.get('content-type')]).toEqual([200, `${type}; charset=utf-8`]);
			expect(await response.text()).toBe(build());
		})
	);
});

test('every page is either in the sitemap or hidden from search, never both or neither', () => {
	const pages = PAGE_ROUTES.filter((id) => id !== RETIRED_PAGE);
	// Every run checks every route, in any order.
	fc.assert(
		fc.property(anyOrder(pages), anyOrder(PUBLIC_ROUTES), (routes, publicRoutes) => {
			for (const route of routes) expect(isNoIndexRoute(route), route).toBe(!PUBLIC_ROUTES.includes(route));
			for (const route of publicRoutes) expect(PAGE_ROUTES, route).toContain(route);
			expect(isNoIndexRoute(RETIRED_PAGE)).toBe(false);
		})
	);
});

test('every endpoint is hidden from search unless it is a published file', () => {
	fc.assert(
		fc.property(anyOrder(ENDPOINT_ROUTES), (routes) => {
			for (const route of routes) expect(isNoIndexRoute(route), route).toBe(!PUBLISHED_FILES.includes(route));
		})
	);
});

test('a new page under a private section is hidden too, and a public name that only starts alike is not', () => {
	const pathArb = fc.array(labelArb, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'));
	fc.assert(
		fc.property(fc.constantFrom('/(app)', '/api', '/invite', '/demo'), pathArb, labelArb, (section, rest, tail) => {
			expect(isNoIndexRoute(`${section}/${rest}`)).toBe(true);
			expect(isNoIndexRoute(`${section}${tail}`)).toBe(false);
			expect(isNoIndexRoute(`/${tail}${section}/${rest}`)).toBe(false);
		})
	);
	// A request that matches no route has no id.
	for (const none of [null, undefined, '']) expect(isNoIndexRoute(none)).toBe(false);
});

test('every public page names its one address, and the layout and the page never both do', async () => {
	await fc.assert(
		fc.asyncProperty(anyOrder([...PUBLIC_PAGES]), async (paths) => {
			for (const path of paths) {
				const { file, source } = pageSources[withoutSlash(path)];
				const fromLayout = canonicalUrl(path);
				if (fromLayout !== null) {
					expect(fromLayout).toBe(ORIGIN + path);
					expect(source, path).not.toMatch(/BlogMeta|rel="canonical"/);
					continue;
				}
				const { default: Page } = await import(/* @vite-ignore */ file);
				const data = { locale: 'en', canonical: ORIGIN + path, siteOrigin: ORIGIN, allowance: { ok: true, allowance: { tier: 'visitor', used: 0, limit: 1 } } };
				expect(render(Page, { props: { data } as never }).head.match(/<link rel="canonical"/g), path).toHaveLength(1);
			}
		})
	);
}, 180_000);

test('a page keeps its one address with or without a final slash, and a page that is not public has none', () => {
	fc.assert(
		fc.property(siteArb, fc.constantFrom(...PUBLIC_ROUTES), fc.constantFrom(...PAGE_ROUTES, ...ENDPOINT_ROUTES), labelArb, ({ origin, setting }, route, any, tail) => {
			mocks.env.APP_URL = setting;
			const canonical = canonicalUrl(route);
			if (route !== '/') expect(canonicalUrl(`${route}/`)).toBe(canonical);
			if (canonical !== null) expect(canonical).toBe(origin + PUBLIC_PAGES[PUBLIC_ROUTES.indexOf(route)]);
			if (!PUBLIC_ROUTES.includes(any)) expect(canonicalUrl(any)).toBeNull();
			for (const other of [`${route === '/' ? '' : route}/${tail}--new`, `/${tail}--new`]) expect(canonicalUrl(other)).toBeNull();
		})
	);
});

// The routes the app serves with a final slash. Loaded before the tests, so no test is charged with what an import runs.
const slashed: string[] = [];
beforeAll(async () => {
	const options = import.meta.glob('../../routes/**/+{page,layout}{,.server}.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
	for (const [file, source] of Object.entries(options)) {
		if (!/^export .*\btrailingSlash\b/m.test(source)) continue;
		const { trailingSlash } = await import(/* @vite-ignore */ file);
		if (trailingSlash === 'always') slashed.push(routeId(file));
	}
});

test('a public page is listed with a final slash exactly when the app serves it with one, so no listed address redirects', () => {
	fc.assert(
		fc.property(anyOrder([...PUBLIC_PAGES]), (paths) => {
			const listed = sitemapPaths();
			for (const path of paths.filter((page) => page !== '/')) {
				expect(listed).toContain(path);
				const served = slashed.some((route) => `${withoutSlash(path)}/`.startsWith(`${route}/`));
				expect(path.endsWith('/'), path).toBe(served);
			}
		})
	);
});

test('without an address, a page that needs one fails and any other page still loads', () => {
	fc.assert(
		fc.property(anyOrder(PAGE_ROUTES), (routes) => {
			mocks.env.APP_URL = undefined;
			for (const route of routes) {
				if (PUBLIC_ROUTES.includes(route) && !/BlogMeta|rel="canonical"/.test(pageSources[route].source) && route !== '/') continue;
				expect(canonicalUrl(route), route).toBeNull();
			}
		})
	);
});

test('the pages that must load while the database is down are public pages, or the retired address', () => {
	fc.assert(
		fc.property(anyOrder([...PUBLIC_BLOG_ROUTE_IDS]), (routes) => {
			const listed = sitemapPaths().map(withoutSlash);
			for (const route of routes) expect([...listed, RETIRED_PAGE], route).toContain(route);
			expect(new Set(routes).size).toBe(routes.length);
		})
	);
});
