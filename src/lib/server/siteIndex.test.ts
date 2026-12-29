import { beforeEach, expect, test, vi } from 'vitest';
import { canonicalUrl, isNoIndexRoute, llmsTxt, PUBLIC_PAGES, robotsTxt, sitemapXml } from './siteIndex';
import { GET as robotsGet } from '../../routes/robots.txt/+server';
import { GET as sitemapGet } from '../../routes/sitemap.xml/+server';
import { GET as llmsGet } from '../../routes/llms.txt/+server';

const mocks = vi.hoisted(() => ({
	env: { APP_URL: 'https://moderaty.example' } as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

beforeEach(() => {
	mocks.env.APP_URL = 'https://moderaty.example';
});

const PRIVATE_PATHS = [
	'/api/',
	'/account',
	'/account-deleted',
	'/channels/',
	'/connect-channel',
	'/consent',
	'/dashboard',
	'/help',
	'/invite/',
	'/logout',
	'/org',
	'/usage'
];

test('the blog index and articles each have one sitemap entry and stay indexable', () => {
	for (const path of ['/blogs/', '/blogs/how-to-deal-with-hate-comments-on-youtube/', '/blogs/how-to-stop-spam-and-scam-comments-on-youtube/']) {
		expect(sitemapXml().split(`<loc>https://moderaty.example${path}</loc>`)).toHaveLength(2);
		expect(isNoIndexRoute(path.replace(/\/$/, ''))).toBe(false);
	}
	for (const path of ['/blog/', '/guides/youtube-hate-comments/']) {
		expect(sitemapXml()).not.toContain(`<loc>https://moderaty.example${path}</loc>`);
	}
});

test('the sitemap lists exactly the public pages as absolute APP_URL URLs', () => {
	const xml = sitemapXml();

	expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
	expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
	expect(xml.match(/<loc>/g)).toHaveLength(PUBLIC_PAGES.length);
	for (const path of PUBLIC_PAGES) {
		expect(xml).toContain(`<loc>https://moderaty.example${path === '/' ? '/' : path}</loc>`);
	}
});

test('the explainer keeps its requested trailing-slash URL in the sitemap and llms index', () => {
	expect(PUBLIC_PAGES).toContain('/how-it-works/');
	expect(canonicalUrl('/how-it-works/')).toBe('https://moderaty.example/how-it-works/');
	expect(canonicalUrl('/how-it-works')).toBe('https://moderaty.example/how-it-works/');
	expect(sitemapXml()).toContain('<loc>https://moderaty.example/how-it-works/</loc>');
	expect(llmsTxt()).toContain('[How Moderaty works](https://moderaty.example/how-it-works/)');
});

// The one public page that lives under a signed-in path.
const PUBLIC_UNDER_PRIVATE: Record<string, string[]> = { '/help': ['/help/youtube-moderator-permissions/'] };

test.each(PRIVATE_PATHS)('the sitemap publishes nothing private under %s', (privatePath) => {
	const published = [...sitemapXml().matchAll(/<loc>https:\/\/moderaty\.example([^<]*)<\/loc>/g)].map(([, path]) => path);
	expect(published).toHaveLength(PUBLIC_PAGES.length);
	expect(published.filter((path) => path.startsWith(privatePath))).toEqual(PUBLIC_UNDER_PRIVATE[privatePath] ?? []);
});

test('robots.txt bars only /api/ — internal pages stay crawlable so their noindex header is seen', () => {
	const body = robotsTxt();

	expect(body.startsWith('User-agent: *\n')).toBe(true);
	// A Disallow hides X-Robots-Tag from crawlers, so internal PAGES are
	// deliberately not listed here (isNoIndexRoute marks them instead).
	// /api/ stays: those are endpoints, not pages, and bots should not fetch
	// the OAuth/webhook endpoints at all.
	expect(body.match(/^Disallow:.*$/gm)).toEqual(['Disallow: /api/']);
	for (const path of PRIVATE_PATHS.filter((p) => p !== '/api/')) {
		expect(body).not.toContain(`Disallow: ${path}`);
	}
	expect(body.trimEnd().endsWith('Sitemap: https://moderaty.example/sitemap.xml')).toBe(true);
});

test.each([
	'/(app)/dashboard',
	'/(app)/channels/[id]',
	'/(app)/org/switch',
	'/api/cron',
	'/api/health',
	'/invite/[token]',
	'/consent',
	'/connect-channel',
	'/logout',
	'/account-deleted',
	'/contact/verify'
])('isNoIndexRoute marks %s as internal', (routeId) => {
	expect(isNoIndexRoute(routeId)).toBe(true);
});

test.each([
	'/',
	'/login',
	'/pricing',
	'/contact',
	'/privacy',
	'/terms',
	'/dpa',
	'/robots.txt',
	'/sitemap.xml',
	'/llms.txt',
	null,
	undefined
])('isNoIndexRoute leaves %s indexable', (routeId) => {
	expect(isNoIndexRoute(routeId)).toBe(false);
});

test('llms.txt is a markdown index whose links all resolve under APP_URL', () => {
	const body = llmsTxt();

	expect(body.startsWith('# Moderaty\n')).toBe(true);
	expect(body).toContain('> Comment protection for YouTube creators');
	expect(body).toContain('## Product');
	expect(body).toContain('## Legal');
	for (const path of ['/pricing', '/contact', '/login', '/terms', '/privacy', '/dpa']) {
		expect(body).toContain(`](https://moderaty.example${path})`);
	}
	// Every markdown link target lives on this instance — no third-party host.
	for (const [, href] of body.matchAll(/\]\(([^)]+)\)/g)) {
		expect(href.startsWith('https://moderaty.example/')).toBe(true);
	}
});

test.each([
	['robotsTxt', robotsTxt],
	['sitemapXml', sitemapXml],
	['llmsTxt', llmsTxt]
])('%s fails loudly with 500 when APP_URL is not configured', (_name, build) => {
	mocks.env.APP_URL = undefined;

	let thrown: unknown;
	try {
		build();
	} catch (e) {
		thrown = e;
	}
	expect(thrown).toMatchObject({ status: 500, body: { message: 'APP_URL is not configured' } });
});

test.each([
	['malformed', 'https://[invalid'],
	['file URL', 'file:///tmp/site'],
	['credentials', 'https://u&v:secret@example.com'],
	['path', 'https://moderaty.example/path'],
	['query', 'https://moderaty.example?secret=1']
])('all site-index builders reject an invalid %s APP_URL without leaking credentials', (_reason, appUrl) => {
	mocks.env.APP_URL = appUrl;
	const thrownErrors = [robotsTxt, sitemapXml, llmsTxt].map((build) => {
		try {
			build();
		} catch (e) {
			return e;
		}
		return undefined;
	});

	for (const thrown of thrownErrors) {
		expect(thrown).toMatchObject({
			status: 500,
			body: { message: 'APP_URL is not configured as a valid absolute http(s) origin' }
		});
		expect(JSON.stringify(thrown)).not.toContain('secret');
		expect(JSON.stringify(thrown)).not.toContain('u&v');
	}
});

test('site-index builders normalize valid APP_URL values to their origin', () => {
	mocks.env.APP_URL = 'HTTPS://MODERATY.example:443/';

	expect(robotsTxt()).toContain('Sitemap: https://moderaty.example/sitemap.xml');
	expect(sitemapXml()).toContain('<loc>https://moderaty.example/</loc>');
	expect(llmsTxt()).toContain('](https://moderaty.example/pricing)');
});

test('the sitemap endpoint answers 200 application/xml with the built body', async () => {
	const res = await sitemapGet({} as never);

	expect(res.status).toBe(200);
	expect(res.headers.get('content-type')).toBe('application/xml; charset=utf-8');
	expect(await res.text()).toBe(sitemapXml());
});

test('the robots endpoint answers 200 text/plain with the built body', async () => {
	const res = await robotsGet({} as never);

	expect(res.status).toBe(200);
	expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
	expect(await res.text()).toBe(robotsTxt());
});

test('the llms endpoint answers 200 text/plain with the built body', async () => {
	const res = await llmsGet({} as never);

	expect(res.status).toBe(200);
	expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
	expect(await res.text()).toBe(llmsTxt());
});

test.each([
	['/pricing', 'https://moderaty.example/pricing'],
	['/pricing/', 'https://moderaty.example/pricing'],
	['/contact', 'https://moderaty.example/contact'],
	['/login', 'https://moderaty.example/login'],
	['/privacy', 'https://moderaty.example/privacy'],
	['/terms', 'https://moderaty.example/terms'],
	['/dpa', 'https://moderaty.example/dpa']
])('%s gets the configured-origin canonical %s', (pathname, expected) => {
	expect(canonicalUrl(pathname)).toBe(expected);
});

test.each(['/', '/blogs/', '/blogs/how-to-deal-with-hate-comments-on-youtube/', '/dashboard', '/consent', '/api/health', '/unknown'])(
	'%s gets no layout canonical: it owns its own or is not an indexable layout page',
	(pathname) => {
		expect(canonicalUrl(pathname)).toBeNull();
	}
);

test('a canonical page fails loudly when APP_URL is missing instead of emitting a relative canonical', () => {
	mocks.env.APP_URL = undefined;
	expect(() => canonicalUrl('/pricing')).toThrow();
	expect(canonicalUrl('/dashboard')).toBeNull();
});

test('every sitemap page is either canonicalised by the layout or by its own route', () => {
	const selfManaged = ['/', '/blogs/', '/blogs/how-to-deal-with-hate-comments-on-youtube/', '/blogs/how-to-stop-spam-and-scam-comments-on-youtube/', '/guides/', '/guides/youtube-comment-moderation/', '/guides/youtube-comment-moderation-settings/', '/guides/comment-review-routine/', '/tools/youtube-money-calculator/', '/tools/youtube-comment-searcher/', '/moderaty-vs-commentshark/', '/compare/youtube-studio-vs-moderaty/', '/guides/openai-api-key-for-moderaty/', '/help/youtube-moderator-permissions/', '/tools/youtube-comment-rule-tester/', '/security/'];
	for (const path of PUBLIC_PAGES) {
		expect(canonicalUrl(path) !== null || selfManaged.includes(path)).toBe(true);
	}
});

test.each(['/demo/dashboard', '/demo/channel', '/demo/channel/queue', '/demo/channel/rules', '/demo/channel/log'])(
	'isNoIndexRoute marks the demo page %s as internal',
	(routeId) => {
		expect(isNoIndexRoute(routeId)).toBe(true);
	}
);

test('a public route whose name merely starts with "demo" stays indexable', () => {
	expect(isNoIndexRoute('/demonstration')).toBe(false);
});

test('demo pages never appear in the sitemap, llms.txt or the public page list', () => {
	expect(PUBLIC_PAGES.some((path) => path.startsWith('/demo'))).toBe(false);
	expect(sitemapXml()).not.toContain('/demo');
	expect(llmsTxt()).not.toContain('/demo');
});

test('the calculator owns its canonical, so the layout does not add a second one', () => {
	expect(canonicalUrl('/tools/youtube-money-calculator/')).toBeNull();
	expect(canonicalUrl('/tools/youtube-money-calculator')).toBeNull();
});
