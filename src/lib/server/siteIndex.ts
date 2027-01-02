import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { routes } from '$app/manifest';
import { HATE_COMMENTS } from '$lib/blogs/hate-comments';
import { SPAM_COMMENTS } from '$lib/blogs/spam-comments';
import { MODERATION_GUIDE } from '$lib/blogs/moderation-guide';
import { GUIDES_INDEX } from '$lib/blogs/guides-index';
import { COMMENT_SETTINGS_GUIDE } from '$lib/blogs/comment-settings-guide';
import { COMMENT_REVIEW_ROUTINE } from '$lib/blogs/comment-review-routine';
import { COMMENTSHARK_COMPARISON } from '$lib/blogs/commentshark-comparison';
import { YOUTUBE_STUDIO_COMPARISON } from '$lib/blogs/youtube-studio-comparison';
import { OPENAI_KEY_GUIDE } from '$lib/blogs/openai-key-guide';
import { MODERATOR_PERMISSIONS_GUIDE } from '$lib/blogs/moderator-permissions-guide';
import { YOUTUBE_RULE_TESTER } from '$lib/tools/rule-tester-content';
import { SECURITY_PAGE } from '$lib/landing/security';
import { YOUTUBE_MONEY_CALCULATOR } from '$lib/tools/youtube-money-content';
import { YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';
import { assertPagesDated, publishedPages } from './publishing';
import { SCHEDULED_PAGES } from './scheduledPages';

// Editorial and tool pages, in sitemap order. Each one renders its own
// <link rel="canonical">, so the sitemap, canonical and route lists below
// all build from this one list.
const EDITORIAL_PATHS: readonly string[] = [
	HATE_COMMENTS.path,
	SPAM_COMMENTS.path,
	GUIDES_INDEX.path,
	MODERATION_GUIDE.path,
	COMMENT_SETTINGS_GUIDE.path,
	COMMENT_REVIEW_ROUTINE.path,
	OPENAI_KEY_GUIDE.path,
	MODERATOR_PERMISSIONS_GUIDE.path,
	YOUTUBE_MONEY_CALCULATOR.path,
	YOUTUBE_COMMENT_SEARCHER.path,
	YOUTUBE_RULE_TESTER.path,
	COMMENTSHARK_COMPARISON.path,
	YOUTUBE_STUDIO_COMPARISON.path,
	SECURITY_PAGE.path
];

// Retired estimator URL: it still serves the calculator while the database is down.
const RETIRED_ESTIMATOR = '/tools/youtube-income-estimator';

// The crawlable surface: marketing, legal, public utility and editorial
// pages. Everything else — the (app) console, OAuth/consent/invite/verify
// flow pages, and /api — is authenticated or single-use and stays out of
// the sitemap on purpose.
// This list and EDITORIAL_PATHS are closed: they hold the pages that were live
// before publish dates existed. A new page goes in scheduledPages.ts.
const UNDATED_PAGES = [
	'/',
	'/how-it-works/',
	'/pricing',
	'/contact',
	'/login',
	'/privacy',
	'/terms',
	'/dpa',
	'/blogs/',
	...EDITORIAL_PATHS
] as const;

/** Every public page, including the dated ones whose day has not started. */
export const PUBLIC_PAGES: readonly string[] = [...UNDATED_PAGES, ...SCHEDULED_PAGES.map((page) => page.path)];

/** The public pages a visitor can open at an instant, in sitemap order. */
export function livePages(now: Date): string[] {
	return [...UNDATED_PAGES, ...publishedPages(now).map((page) => page.path)];
}

// Pages whose own route renders <link rel="canonical">, as every dated page does; the root layout covers the rest.
const SELF_CANONICAL_PAGES: readonly string[] = ['/', '/blogs/', ...EDITORIAL_PATHS];
const LAYOUT_CANONICAL_PAGES = UNDATED_PAGES.filter((path) => !SELF_CANONICAL_PAGES.includes(path));

// Runtime-rendered editorial and legal pages need the configured origin, not a session or DB.
// The comment searcher is left off this list.
export const PUBLIC_BLOG_ROUTE_IDS = [
	'/how-it-works',
	'/blogs',
	...EDITORIAL_PATHS.filter((path) => path !== YOUTUBE_COMMENT_SEARCHER.path).map((path) => path.slice(0, -1)),
	RETIRED_ESTIMATOR,
	'/privacy',
	'/terms',
	'/dpa'
];

// Route ids that must never appear in a search index: the authenticated
// (app) console, the screenshot-only /demo pages, single-use flow pages,
// and every API endpoint. Keyed on
// route.id (not the URL) so trailing-slash variants and param routes match.
// The header these drive (X-Robots-Tag, set in hooks.server.ts) also marks
// the 302 an anonymous crawler gets from an auth-gated page, where a <meta>
// tag could never exist.
const NOINDEX_ROUTES = ['/consent', '/connect-channel', '/logout', '/account-deleted', '/contact/verify'];
const NOINDEX_PREFIXES = ['/(app)/', '/api/', '/invite/', '/demo/'];

export function isNoIndexRoute(routeId: string | null | undefined): boolean {
	if (!routeId) return false;
	return NOINDEX_ROUTES.includes(routeId) || NOINDEX_PREFIXES.some((prefix) => routeId.startsWith(prefix));
}

// Runs when the build loads the server code, so a page without a date stops the build.
assertPagesDated(
	routes.filter((route) => route.page && !isNoIndexRoute(route.id)).map((route) => route.id),
	[...UNDATED_PAGES, RETIRED_ESTIMATOR]
);

/**
 * Return the canonical public APP_URL origin, independent of the request host.
 * Missing or malformed configuration fails with HTTP 500 without exposing its value.
 */
export function siteOrigin(): string {
	if (!env.APP_URL) throw error(500, 'APP_URL is not configured');
	const parsed = URL.parse(env.APP_URL);
	if (
		!parsed ||
		(parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
		parsed.username ||
		parsed.password ||
		parsed.pathname !== '/' ||
		parsed.search ||
		parsed.hash ||
		env.APP_URL.includes('?') ||
		env.APP_URL.includes('#')
	) {
		throw error(500, 'APP_URL is not configured as a valid absolute http(s) origin');
	}
	return parsed.origin;
}

/**
 * The canonical URL for a public page the root layout canonicalises: the
 * configured origin plus the page path only, so query strings, fragments, the
 * request host and trailing-slash variants never leak into it. Returns null
 * for pages that own their canonical or are not indexable layout pages.
 */
export function canonicalUrl(pathname: string): string | null {
	const path = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
	const canonicalPath = LAYOUT_CANONICAL_PAGES.find((candidate) => {
		const candidatePath = candidate.length > 1 ? candidate.replace(/\/$/, '') : candidate;
		return candidatePath === path;
	});
	if (!canonicalPath) return null;
	return new URL(canonicalPath, siteOrigin()).toString();
}

/** Keep internal pages crawlable for noindex headers and link the configured sitemap. */
export function robotsTxt(): string {
	return [
		'User-agent: *',
		// Only /api stays barred — it is endpoints, not pages. Internal pages
		// stay crawlable so their X-Robots-Tag: noindex header (see
		// isNoIndexRoute / hooks.server.ts) is actually seen: a Disallow would
		// hide the tag, letting bare URLs index anyway.
		'Disallow: /api/',
		'',
		`Sitemap: ${new URL('/sitemap.xml', siteOrigin()).toString()}`,
		''
	].join('\n');
}

/** List only reviewed public routes that are live as absolute URLs under the configured origin. */
export function sitemapXml(now = new Date()): string {
	const base = siteOrigin();
	const urls = livePages(now).map((path) =>
		['\t<url><loc>', new URL(path, base).toString(), '</loc></url>'].join('')
	).join('\n');
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
		urls,
		'</urlset>',
		''
	].join('\n');
}

/** Build the product, blog, and legal discovery links of live pages under the configured origin. */
export function llmsTxt(now = new Date()): string {
	const base = siteOrigin();
	const link = (path: string) => new URL(path, base).toString();
	return [
		'# Moderaty',
		'',
		'> Comment protection for YouTube creators. Moderaty checks published comments and',
		'> replies on connected, active channels in background batches. Protected handles',
		'> and optional rules run before AI screening and scoring. Uncertain results and scoring',
		'> failures require review. If a check runs out of time, unfinished comments retry',
		'> on a later check instead. Replies are checked on channels where the owner has turned on reply moderation.',
		'> Live chat moderation is coming soon. Until it ships, live chat is outside this scope. Separate sweeps of YouTube-held or spam comments are also outside',
		'> this scope. An optional read-only feedback digest groups recurring viewer feedback.',
		'> Moderaty is source-available under PolyForm Shield License 1.0.0.',
		'',
		'## Product',
		'',
		`- [Home](${link('/')}) — feature overview, how it works, and FAQ`,
		`- [How Moderaty works](${link('/how-it-works/')}) — rules, AI scoring, human review, history, digests, and hosting`,
		`- [Pricing](${link('/pricing')}) — plans and usage-based billing`,
		`- [${SECURITY_PAGE.title}](${link(SECURITY_PAGE.path)}) — YouTube permission, stored data, team roles and disconnecting`,
		`- [Contact](${link('/contact')}) — support and inquiries`,
		`- [Sign in](${link('/login')}) — Google sign-in`,
		`- [Blogs](${link('/blogs/')}) — YouTube comment moderation advice`,
		`- [${HATE_COMMENTS.title}](${link(HATE_COMMENTS.path)}) — choosing a response to hurtful comments`,
		`- [${SPAM_COMMENTS.title}](${link(SPAM_COMMENTS.path)}) — native controls and review for recurring spam patterns`,
		`- [Guides](${link(GUIDES_INDEX.path)}) — long-form YouTube comment moderation guides`,
		`- [${MODERATION_GUIDE.title}](${link(MODERATION_GUIDE.path)}) — choosing actions, settings and a review workflow`,
		`- [${COMMENT_SETTINGS_GUIDE.title}](${link(COMMENT_SETTINGS_GUIDE.path)}) — video comment settings and Community viewer-post controls`,
		`- [${COMMENT_REVIEW_ROUTINE.title}](${link(COMMENT_REVIEW_ROUTINE.path)}) — a timed routine for held and published comments`,
		`- [${OPENAI_KEY_GUIDE.title}](${link(OPENAI_KEY_GUIDE.path)}) — set up an OpenAI API key for the Lifetime plan`,
		`- [${MODERATOR_PERMISSIONS_GUIDE.title}](${link(MODERATOR_PERMISSIONS_GUIDE.path)}) — owner and moderator permissions for comments and live chat`,
		`- [${YOUTUBE_MONEY_CALCULATOR.title}](${link(YOUTUBE_MONEY_CALCULATOR.path)}) — free estimate from your views and your own RPM`,
		`- [${YOUTUBE_COMMENT_SEARCHER.title}](${link(YOUTUBE_COMMENT_SEARCHER.path)}) — free keyword search of the public comments on any YouTube video`,
		`- [${YOUTUBE_RULE_TESTER.title}](${link(YOUTUBE_RULE_TESTER.path)}) — free test of keyword, regex and blocked-user rules on sample comments`,
		`- [${COMMENTSHARK_COMPARISON.title}](${link(COMMENTSHARK_COMPARISON.path)}) — what each does, how each bills, and which fits your channel`,
		`- [${YOUTUBE_STUDIO_COMPARISON.title}](${link(YOUTUBE_STUDIO_COMPARISON.path)}) — YouTube's native comment controls next to Moderaty's rules, AI scoring and review`,
		...publishedPages(now).map((page) => `- [${page.title}](${link(page.path)}) — ${page.description}`),
		'',
		'## Legal',
		'',
		`- [Terms of Service](${link('/terms')})`,
		`- [Privacy Policy](${link('/privacy')})`,
		`- [Data Processing Agreement](${link('/dpa')})`,
		'',
		'## Optional',
		'',
		`- [Sitemap](${link('/sitemap.xml')})`,
		`- [robots.txt](${link('/robots.txt')})`,
		''
	].join('\n');
}
