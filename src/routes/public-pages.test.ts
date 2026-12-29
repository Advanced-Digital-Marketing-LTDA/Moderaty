import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { readingText, visibleText } from './blogs/article-text';
import Homepage from './+page.svelte';
import HowItWorks from './how-it-works/+page.svelte';
import Pricing from './pricing/+page.svelte';
import BlogsIndex from './blogs/+page.svelte';
import HateArticle from './blogs/how-to-deal-with-hate-comments-on-youtube/+page.svelte';
import SpamArticle from './blogs/how-to-stop-spam-and-scam-comments-on-youtube/+page.svelte';
import GuidesIndex from './guides/+page.svelte';
import RoutineGuide from './guides/comment-review-routine/+page.svelte';
import ModerationGuide from './guides/youtube-comment-moderation/+page.svelte';
import SettingsGuide from './guides/youtube-comment-moderation-settings/+page.svelte';
import CommentSharkComparison from './moderaty-vs-commentshark/+page.svelte';
import StudioComparison from './compare/youtube-studio-vs-moderaty/+page.svelte';
import OpenAiKeyGuide from './guides/openai-api-key-for-moderaty/+page.svelte';
import ModeratorPermissionsGuide from './help/youtube-moderator-permissions/+page.svelte';
import RuleTester from './tools/youtube-comment-rule-tester/+page.svelte';
import Security from './security/+page.svelte';
import Terms from '$lib/components/landing/legal/Terms.svelte';
import { HATE_COMMENTS } from '$lib/blogs/hate-comments';
import { SPAM_COMMENTS } from '$lib/blogs/spam-comments';
import { COMMENT_REVIEW_ROUTINE } from '$lib/blogs/comment-review-routine';
import { MODERATION_GUIDE } from '$lib/blogs/moderation-guide';
import { COMMENT_SETTINGS_GUIDE } from '$lib/blogs/comment-settings-guide';
import { COMMENTSHARK_COMPARISON } from '$lib/blogs/commentshark-comparison';
import { YOUTUBE_STUDIO_COMPARISON } from '$lib/blogs/youtube-studio-comparison';
import { OPENAI_KEY_GUIDE } from '$lib/blogs/openai-key-guide';
import { MODERATOR_PERMISSIONS_GUIDE } from '$lib/blogs/moderator-permissions-guide';
import { YOUTUBE_RULE_TESTER } from '$lib/tools/rule-tester-content';
import { SECURITY_PAGE } from '$lib/landing/security';
import { GUIDES_INDEX } from '$lib/blogs/guides-index';
import { PUBLIC_BLOG_ROUTE_IDS, llmsTxt, sitemapXml } from '$lib/server/siteIndex';
import { createRawSnippet } from 'svelte';
import Layout from './+layout.svelte';

// Structure only: canonical and social-preview addresses, link attributes,
// and anchors. No assertion here reads
// rendered wording, so editing copy never requires editing this file.
const ORIGIN = 'https://moderaty.example';
const PRICING_CANONICAL = `${ORIGIN}/pricing`;

const mocks = vi.hoisted(() => ({ canonical: 'https://moderaty.example/pricing' as string | null }));
vi.mock('$app/state', () => ({
	page: { get data() { return { locale: 'en', canonical: mocks.canonical }; }, url: new URL('https://moderaty.example/') },
	navigating: { to: null }
}));
vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'https://moderaty.example' } }));

const pageData = (path: string, siteOrigin = ORIGIN) => ({
	locale: 'en' as const,
	canonical: new URL(path, siteOrigin).href,
	siteOrigin
});
const articleData = { locale: 'en' as const, canonical: null, siteOrigin: ORIGIN };

const attribute = (html: string, selector: 'property' | 'name' | 'rel', value: string, field: 'content' | 'href') => {
	const tags = [...html.matchAll(/<(?:meta|link)\b[^>]*>/g)].map((match) => match[0]);
	const tag = tags.find((candidate) => new RegExp(`\\b${selector}="${value}"`).test(candidate));
	return tag?.match(new RegExp(`\\b${field}="([^"]*)"`))?.[1];
};

const idsIn = (html: string) => new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id));

const externalAnchors = (html: string) => [...html.matchAll(/<a\b([^>]*href="https?:\/\/[^"]*"[^>]*)>/g)].map(([, attributes]) => attributes);

const homepageBody = render(Homepage, { props: { data: pageData('/') } }).body;

const PAGES = [
	{ name: 'homepage', path: '/', render: () => render(Homepage, { props: { data: pageData('/') } }) },
	{ name: 'how it works', path: '/how-it-works/', render: () => render(HowItWorks, { props: { data: pageData('/how-it-works/') } }) },
	{ name: 'pricing', path: '/pricing', render: () => render(Pricing) },
	{ name: 'blogs index', path: '/blogs/', render: () => render(BlogsIndex, { props: { data: articleData } }) },
	{ name: 'hate comments article', path: HATE_COMMENTS.path, render: () => render(HateArticle, { props: { data: articleData } }) },
	{ name: 'spam comments article', path: SPAM_COMMENTS.path, render: () => render(SpamArticle, { props: { data: articleData } }) },
	{ name: 'guides index', path: '/guides/', render: () => render(GuidesIndex, { props: { data: articleData } }) },
	{ name: 'comment review routine guide', path: COMMENT_REVIEW_ROUTINE.path, render: () => render(RoutineGuide, { props: { data: articleData } }) },
	{ name: 'moderation guide', path: MODERATION_GUIDE.path, render: () => render(ModerationGuide, { props: { data: articleData } }) },
	{ name: 'comment settings guide', path: COMMENT_SETTINGS_GUIDE.path, render: () => render(SettingsGuide, { props: { data: articleData } }) },
	{ name: 'CommentShark comparison', path: COMMENTSHARK_COMPARISON.path, render: () => render(CommentSharkComparison, { props: { data: articleData } }) },
	{ name: 'YouTube Studio comparison', path: YOUTUBE_STUDIO_COMPARISON.path, render: () => render(StudioComparison, { props: { data: articleData } }) },
	{ name: 'OpenAI key guide', path: OPENAI_KEY_GUIDE.path, render: () => render(OpenAiKeyGuide, { props: { data: articleData } }) },
	{ name: 'moderator permissions guide', path: MODERATOR_PERMISSIONS_GUIDE.path, render: () => render(ModeratorPermissionsGuide, { props: { data: articleData } }) },
	{ name: 'rule tester', path: YOUTUBE_RULE_TESTER.path, render: () => render(RuleTester, { props: { data: articleData } }) },
	{ name: 'security', path: SECURITY_PAGE.path, render: () => render(Security, { props: { data: articleData } }) }
] as const;

// These pages leave the canonical tag to the root layout (see how-it-works
// /page.test history); their social URL must still match the address they serve.
const LAYOUT_CANONICAL = new Set<string>(['/how-it-works/', '/pricing']);
// Pages that must contain at least one link of the given kind, so an empty
// loop cannot pass silently.
const EXTERNAL_LINK_PATHS = new Set<string>(['/', '/how-it-works/', '/pricing', HATE_COMMENTS.path, SPAM_COMMENTS.path, COMMENT_REVIEW_ROUTINE.path, MODERATION_GUIDE.path, COMMENT_SETTINGS_GUIDE.path, COMMENTSHARK_COMPARISON.path]);
const IN_PAGE_ANCHOR_PATHS = new Set<string>(['/how-it-works/', HATE_COMMENTS.path, SPAM_COMMENTS.path, COMMENT_REVIEW_ROUTINE.path, MODERATION_GUIDE.path, COMMENT_SETTINGS_GUIDE.path, COMMENTSHARK_COMPARISON.path]);

test.each(PAGES)('$name declares its canonical address and matching social URL', ({ path, render: renderPage }) => {
	const { head } = renderPage();
	const expected = path === '/pricing' ? PRICING_CANONICAL : new URL(path, ORIGIN).href;
	if (LAYOUT_CANONICAL.has(path)) {
		// The root layout owns this tag; a page-level canonical would duplicate it.
		expect(attribute(head, 'rel', 'canonical', 'href')).toBeUndefined();
	} else {
		expect(attribute(head, 'rel', 'canonical', 'href')).toBe(expected);
	}
	expect(attribute(head, 'property', 'og:url', 'content')).toBe(expected);
});

test.each(PAGES)('$name opens every external link in a new tab with noopener', ({ path, render: renderPage }) => {
	const { body } = renderPage();
	const anchors = externalAnchors(body);
	if (EXTERNAL_LINK_PATHS.has(path)) expect(anchors.length).toBeGreaterThan(0);
	for (const attributes of anchors) {
		expect(attributes).toMatch(/\btarget="_blank"/);
		expect(attributes).toMatch(/\brel="[^"]*\bnoopener\b[^"]*"/);
	}
});

test.each(PAGES)('$name anchors resolve within the page', ({ path, render: renderPage }) => {
	const { body } = renderPage();
	const ids = idsIn(body);
	const fragments = [...body.matchAll(/<a\b[^>]*href="#([^"]+)"/g)];
		if (IN_PAGE_ANCHOR_PATHS.has(path)) expect(fragments.length).toBeGreaterThan(0);
		for (const [, fragment] of fragments) {
		expect(ids.has(fragment)).toBe(true);
	}
});

test.each(PAGES)('$name links to homepage sections only when the homepage defines them', ({ render: renderPage }) => {
	const homepageIds = idsIn(homepageBody);
	const { body } = renderPage();
	for (const [, fragment] of body.matchAll(/<a\b[^>]*href="\/#([^"]+)"/g)) {
		expect(homepageIds.has(fragment)).toBe(true);
	}
});

test.each(PAGES)('$name never links to a hard-coded production host', ({ render: renderPage }) => {
	const { body, head } = renderPage();
	const hrefs = [...`${body}${head}`.matchAll(/href="([^"]*)"/g)].map(([, href]) => href);
	// Compare the parsed host, not a substring of the link, so a path or query that merely mentions the name is not mistaken for the host.
	const isProductionHost = (href: string) => {
		const { hostname } = new URL(href, ORIGIN);
		return hostname === 'moderaty.com' || hostname.endsWith('.moderaty.com');
	};
	expect(hrefs.filter(isProductionHost)).toEqual([]);
});

test('the homepage links to no individual blog post or guide', () => {
	expect(homepageBody).not.toMatch(/href="\/(?:blogs|guides)\/[^"]+"/);
});

test.each(['https://selfhost.example', 'http://localhost:5173'])('homepage addresses follow the configured origin %s', (siteOrigin) => {
	const { head } = render(Homepage, { props: { data: pageData('/', siteOrigin) } });
	const home = new URL('/', siteOrigin).href;
	const image = new URL('/og.png', siteOrigin).href;
	expect(attribute(head, 'rel', 'canonical', 'href')).toBe(home);
	expect(attribute(head, 'property', 'og:url', 'content')).toBe(home);
	expect(attribute(head, 'property', 'og:image', 'content')).toBe(image);
	expect(attribute(head, 'name', 'twitter:image', 'content')).toBe(image);
	expect(head).not.toContain('https://moderaty.com');
});

test('pricing links to terms sections that exist on the terms page', () => {
	const { body } = render(Pricing);
	const terms = idsIn(render(Terms).body);
	const termsLinks = [...body.matchAll(/href="\/terms#([^"]+)"/g)];
	expect(termsLinks.length).toBeGreaterThan(0);
	for (const [, id] of termsLinks) {
		expect(terms.has(id)).toBe(true);
	}
});

test('pricing refuses to render without the layout canonical', () => {
	mocks.canonical = null;
	try {
		expect(() => render(Pricing).head).toThrow(/canonical/i);
	} finally {
		mocks.canonical = 'https://moderaty.example/pricing';
	}
});

const ARTICLE_RENDERS = [
	{ title: HATE_COMMENTS.title, path: HATE_COMMENTS.path, render: () => render(HateArticle, { props: { data: articleData } }) },
	{ title: SPAM_COMMENTS.title, path: SPAM_COMMENTS.path, render: () => render(SpamArticle, { props: { data: articleData } }) },
	{ title: COMMENT_REVIEW_ROUTINE.title, path: COMMENT_REVIEW_ROUTINE.path, render: () => render(RoutineGuide, { props: { data: articleData } }) },
	{ title: MODERATION_GUIDE.title, path: MODERATION_GUIDE.path, render: () => render(ModerationGuide, { props: { data: articleData } }) },
	{ title: COMMENT_SETTINGS_GUIDE.title, path: COMMENT_SETTINGS_GUIDE.path, render: () => render(SettingsGuide, { props: { data: articleData } }) },
	{ title: COMMENTSHARK_COMPARISON.title, path: COMMENTSHARK_COMPARISON.path, render: () => render(CommentSharkComparison, { props: { data: articleData } }) },
	{ title: YOUTUBE_STUDIO_COMPARISON.title, path: YOUTUBE_STUDIO_COMPARISON.path, render: () => render(StudioComparison, { props: { data: articleData } }) },
	{ title: OPENAI_KEY_GUIDE.title, path: OPENAI_KEY_GUIDE.path, render: () => render(OpenAiKeyGuide, { props: { data: articleData } }) }
] as const;

const countWords = (text: string) => text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

test.each([...ARTICLE_RENDERS.map((item) => item.path), GUIDES_INDEX.path, MODERATOR_PERMISSIONS_GUIDE.path, YOUTUBE_RULE_TESTER.path, SECURITY_PAGE.path])('%s is listed in the sitemap and llms index and registered as a public route', (path) => {
	expect(sitemapXml()).toContain(`<loc>${ORIGIN}${path}</loc>`);
	expect(llmsTxt()).toContain(`${ORIGIN}${path}`);
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain(path.slice(0, -1));
});

test('how it works refuses to render without the layout canonical', () => {
	expect(() => render(HowItWorks, { props: { data: { canonical: null, locale: 'en' as const } } }).head).toThrow(/canonical/i);
});

test('the root layout publishes the canonical that pages without their own tag rely on', () => {
	const children = createRawSnippet(() => ({ render: () => '<main></main>', setup: () => {} }));
	const data = { locale: 'en' as const, canonical: `${ORIGIN}/pricing`, siteOrigin: ORIGIN };
	expect(attribute(render(Layout, { props: { data, children } }).head, 'rel', 'canonical', 'href')).toBe(`${ORIGIN}/pricing`);
	expect(attribute(render(Layout, { props: { data: { ...data, canonical: null }, children } }).head, 'rel', 'canonical', 'href')).toBeUndefined();
});

test('the homepage hero links to sign-in and pricing', () => {
	const hero = homepageBody.split('id="top"')[1]?.split('</section>')[0] ?? '';
	expect(hero).toContain('href="/login"');
	expect(hero).toContain('href="/pricing"');
});

test.each(ARTICLE_RENDERS)('$title reading text leaves out the contents navigation', ({ render: renderArticle }) => {
	const body = renderArticle().body;
	expect(countWords(readingText(body))).toBeLessThan(countWords(visibleText(body)));
});

test.each(['https://selfhost.example', 'http://localhost:5173'])('article and index addresses follow the configured origin %s', (siteOrigin) => {
	const data = { locale: 'en' as const, canonical: null, siteOrigin };
	const renders: Array<{ path: string; head: () => string }> = [
		{ path: HATE_COMMENTS.path, head: () => render(HateArticle, { props: { data } }).head },
		{ path: SPAM_COMMENTS.path, head: () => render(SpamArticle, { props: { data } }).head },
		{ path: COMMENT_REVIEW_ROUTINE.path, head: () => render(RoutineGuide, { props: { data } }).head },
		{ path: MODERATION_GUIDE.path, head: () => render(ModerationGuide, { props: { data } }).head },
		{ path: COMMENT_SETTINGS_GUIDE.path, head: () => render(SettingsGuide, { props: { data } }).head },
		{ path: GUIDES_INDEX.path, head: () => render(GuidesIndex, { props: { data } }).head },
		{ path: '/blogs/', head: () => render(BlogsIndex, { props: { data } }).head }
	];
	for (const { path, head: renderHead } of renders) {
		const head = renderHead();
		expect(attribute(head, 'rel', 'canonical', 'href')).toBe(new URL(path, siteOrigin).href);
		expect(head).not.toContain('https://moderaty.com');
	}
});

