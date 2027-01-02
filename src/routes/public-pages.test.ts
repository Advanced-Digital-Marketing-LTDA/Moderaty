import { existsSync } from 'node:fs';
import * as fc from 'fast-check';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { PUBLIC_BLOG_ROUTE_IDS, PUBLIC_PAGES, canonicalUrl, livePages, llmsTxt, sitemapXml } from '$lib/server/siteIndex';
import { SCHEDULED_PAGES } from '$lib/server/scheduledPages';
import { YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';
import { COMMENTSHARK_COMPARISON } from '$lib/blogs/commentshark-comparison';
import { GUIDES_INDEX } from '$lib/blogs/guides-index';
import Footer from '$lib/components/landing/Footer.svelte';
import Layout from './+layout.svelte';

const state = vi.hoisted(() => ({ env: { APP_URL: 'https://moderaty.example' }, data: {} as Record<string, unknown> }));
vi.mock('$env/dynamic/private', () => ({ env: state.env }));
vi.mock('$app/state', () => ({
	page: { get data() { return state.data; }, url: new URL('https://moderaty.example/') },
	navigating: { to: null }
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock('$lib/tools/ruleTester.worker?worker', () => ({ default: class {} }));

// Late enough that every dated page is live, so PUBLIC_PAGES is the whole list.
vi.useFakeTimers({ toFake: ['Date'], now: new Date('2999-01-01T12:00:00Z') });

const trimmed = (path: string) => (path.length > 1 ? path.replace(/\/$/, '') : path);

// Every page outside the signed-in app, by the address it serves.
const modules = import.meta.glob(['./**/+page*.svelte', '!./(app)/**', '!./demo/**', '!./invite/**'], { eager: true, import: 'default' });
const routes = new Map(Object.entries(modules).map(([file, component]) => [trimmed(file.slice(1).replace(/\+page@?\.svelte$/, '')), component]));
const served = Object.keys(import.meta.glob('./**/+server.ts')).map((file) => file.slice(1).replace('/+server.ts', ''));

function draw(path: string, origin: string) {
	state.env.APP_URL = origin;
	const data = {
		locale: 'en',
		canonical: canonicalUrl(path),
		livePages: livePages(new Date()),
		siteOrigin: origin,
		sent: false,
		optInText: 'opt in',
		search: null,
		allowance: { ok: true, allowance: { used: 0, limit: 3, tier: 'visitor' } }
	};
	state.data = data;
	const page = routes.get(trimmed(path));
	if (!page) throw new Error(`no page serves ${path}`);
	// Rendering is lazy and reads the page state, so read it before the next page changes that state.
	const { head, body } = render(page as never, { props: { data, form: null } as never });
	return { head, body };
}

const origin = fc.oneof(
	fc.domain().filter((host) => !/(^|\.)moderaty\.com$/.test(host)).map((host) => `https://${host}`),
	fc.integer({ min: 1024, max: 65535 }).map((port) => `http://localhost:${port}`)
);

const tags = (html: string, name: string) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))].map((match) => match[0]);
const attribute = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const ids = (html: string) => new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));

test('each public page has one canonical address, its own or the layout’s, under the configured origin', () => {
	fc.assert(
		fc.property(origin, (configured) => {
			let cards = 0;
			for (const path of PUBLIC_PAGES) {
				const { head } = draw(path, configured);
				const own = tags(head, 'link').filter((tag) => attribute(tag, 'rel') === 'canonical').map((tag) => attribute(tag, 'href'));
				const social = tags(head, 'meta').filter((tag) => attribute(tag, 'property') === 'og:url').map((tag) => attribute(tag, 'content'));
				const images = [...head.matchAll(/(?:property="og:image"|name="twitter:image") content="([^"]*)"/g)].map((match) => match[1]);
				// A card that shows an address or an image gives the address and both images.
				if (social.length || images.length) {
					cards++;
					expect([social.length, images.length], path).toEqual([1, 2]);
				}
				const expected = new URL(path, configured).href;
				const fromLayout = canonicalUrl(path);
				expect(own, path).toEqual(fromLayout === null ? [expected] : []);
				if (fromLayout !== null) expect(fromLayout, path).toBe(expected);
				else expect(social, path).toEqual([expected]);
				for (const url of social) expect(url, path).toBe(expected);
				for (const image of images) expect(new URL(image).origin, path).toBe(configured);
			}
			expect(cards).toBeGreaterThan(0);
		}),
		{ numRuns: 100 }
	);
});

test('the root layout publishes exactly the canonical address it is given', () => {
	const children = createRawSnippet(() => ({ render: () => '<main></main>' }));
	fc.assert(
		fc.property(fc.option(fc.webUrl()), (canonical) => {
			state.data = { locale: 'en', canonical };
			const { head } = render(Layout, { props: { data: { locale: 'en', canonical }, children } as never });
			const found = tags(head, 'link').filter((tag) => attribute(tag, 'rel') === 'canonical').map((tag) => attribute(tag, 'href')?.replaceAll('&amp;', '&'));
			expect(found).toEqual(canonical === null ? [] : [canonical]);
		})
	);
});

test('no link on a public page is broken, insecure to follow, or tied to the production host', () => {
	fc.assert(
		fc.property(origin, (configured) => {
			const bodies = new Map(PUBLIC_PAGES.map((path) => [trimmed(path), draw(path, configured)]));
			const bodyOf = (path: string) => bodies.get(path)?.body ?? draw(path, configured).body;
			for (const [path, { body, head }] of bodies) {
				for (const tag of tags(body, 'a')) {
					const href = attribute(tag, 'href');
					if (href === undefined) continue;
					const target = new URL(href, new URL(path, configured));
					expect(target.hostname, `${path} → ${href}`).not.toMatch(/(^|\.)moderaty\.com$/);
					// The homepage sends readers to the indexes, never to one article.
					if (path === '/') expect(target.pathname).not.toMatch(/^\/(blogs|guides)\/./);
					if (target.origin !== configured) {
						if (target.protocol === 'mailto:') continue;
						expect(attribute(tag, 'target'), `${path} → ${href}`).toBe('_blank');
						// noreferrer implies noopener.
						expect(attribute(tag, 'rel'), `${path} → ${href}`).toMatch(/\b(noopener|noreferrer)\b/);
						continue;
					}
					const route = trimmed(target.pathname);
					expect(routes.has(route) || served.includes(route) || existsSync(`static${route}`), `${path} → ${href}`).toBe(true);
					if (target.hash.length > 1 && routes.has(route)) expect(ids(bodyOf(route)), `${path} → ${href}`).toContain(decodeURIComponent(target.hash.slice(1)));
				}
				expect(head, path).not.toContain('https://moderaty.com');
			}
			const linked = (body: string) => tags(body, 'a').map((tag) => attribute(tag, 'href') ?? '');
			expect(linked(bodyOf('/pricing')).filter((href) => href.startsWith('/terms#'))).not.toEqual([]);
			expect(linked(render(Footer).body)).toEqual(expect.arrayContaining([GUIDES_INDEX.path, COMMENTSHARK_COMPARISON.path]));
		})
	);
});

test('every public page is offered to search engines and language models, and editorial and legal pages need no database', () => {
	// These read a session or the database, or are dated pages, which may.
	const needDatabase = ['/', '/pricing', '/contact', '/login', YOUTUBE_COMMENT_SEARCHER.path, ...SCHEDULED_PAGES.map((page) => page.path)];
	fc.assert(
		fc.property(origin, (configured) => {
			state.env.APP_URL = configured;
			const listed = [...sitemapXml().matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
			expect(listed).toEqual(PUBLIC_PAGES.map((path) => new URL(path, configured).href));
			const index = llmsTxt();
			for (const url of listed) expect(index).toContain(`](${url})`);
		})
	);
	for (const path of PUBLIC_PAGES) {
		expect(routes.has(trimmed(path)), path).toBe(true);
		expect(PUBLIC_BLOG_ROUTE_IDS.includes(trimmed(path)), path).toBe(!needDatabase.includes(path));
	}
	for (const id of PUBLIC_BLOG_ROUTE_IDS) expect(routes.has(id), id).toBe(true);
	// Every article page, found by the metadata it renders, is listed.
	const sources = import.meta.glob(['./**/+page*.svelte', '!./(app)/**'], { eager: true, query: '?raw', import: 'default' }) as Record<string, string>;
	const articles = Object.keys(sources).filter((file) => sources[file].includes('<BlogMeta')).map((file) => trimmed(file.slice(1).replace(/\+page@?\.svelte$/, '')));
	expect(articles.length).toBeGreaterThan(0);
	for (const article of articles) expect(PUBLIC_PAGES.map(trimmed), article).toContain(article);
});

test('pages that leave their canonical to the layout refuse to render without it', () => {
	const leftToLayout = ['/pricing', '/how-it-works/'];
	fc.assert(
		fc.property(fc.shuffledSubarray(leftToLayout, { minLength: leftToLayout.length }), fc.constantFrom(null, undefined), (paths, missing) => {
			for (const path of paths) {
				const page = routes.get(trimmed(path)) as never;
				state.data = { locale: 'en', canonical: missing };
				expect(() => render(page, { props: { data: state.data } as never }).head).toThrow(/canonical/i);
			}
		})
	);
});
