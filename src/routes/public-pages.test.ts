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
import TermsPage from './terms/+page.svelte';
import DpaPage from './dpa/+page.svelte';
import PrivacyPage from './privacy/+page.svelte';
import ContactPage from './contact/+page.svelte';
import LoginPage from './login/+page.svelte';
import CalculatorPage from './tools/youtube-money-calculator/+page.svelte';
import SearcherPage from './tools/youtube-comment-searcher/+page@.svelte';
import Terms from '$lib/components/landing/legal/Terms.svelte';
import { HOMEPAGE_FAQ_ENTRIES } from '$lib/landing/faq';
import { PRICING_FAQ_ENTRIES } from '$lib/landing/pricing-faq';
import { HATE_COMMENTS, HATE_COMMENTS_EDITION } from '$lib/blogs/hate-comments';
import { SPAM_COMMENTS, SPAM_COMMENTS_EDITION } from '$lib/blogs/spam-comments';
import { COMMENT_REVIEW_ROUTINE, COMMENT_REVIEW_ROUTINE_EDITION } from '$lib/blogs/comment-review-routine';
import { MODERATION_GUIDE, MODERATION_GUIDE_EDITION } from '$lib/blogs/moderation-guide';
import { COMMENT_SETTINGS_GUIDE, COMMENT_SETTINGS_GUIDE_EDITION } from '$lib/blogs/comment-settings-guide';
import { COMMENTSHARK_COMPARISON, COMMENTSHARK_COMPARISON_EDITION } from '$lib/blogs/commentshark-comparison';
import { YOUTUBE_STUDIO_COMPARISON, YOUTUBE_STUDIO_COMPARISON_EDITION } from '$lib/blogs/youtube-studio-comparison';
import { OPENAI_KEY_GUIDE, OPENAI_KEY_GUIDE_EDITION } from '$lib/blogs/openai-key-guide';
import { GUIDES_INDEX } from '$lib/blogs/guides-index';
import { BLOG_AUTHOR } from '$lib/blogs/author';
import { YOUTUBE_MONEY_CALCULATOR } from '$lib/tools/youtube-money-content';
import { YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';
import { PUBLIC_BLOG_ROUTE_IDS, PUBLIC_PAGES, llmsTxt, sitemapXml } from '$lib/server/siteIndex';
import { createRawSnippet } from 'svelte';
import Layout from './+layout.svelte';

// Structure only: canonical and social-preview addresses, link attributes,
// anchors, reading-time arithmetic, and JSON-LD shape. No assertion here reads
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
	{ name: 'OpenAI key guide', path: OPENAI_KEY_GUIDE.path, render: () => render(OpenAiKeyGuide, { props: { data: articleData } }) }
] as const;

const LEGAL_PAGES = [
	{ name: 'terms', path: '/terms', render: () => render(TermsPage) },
	{ name: 'DPA', path: '/dpa', render: () => render(DpaPage) },
	{ name: 'privacy', path: '/privacy', render: () => render(PrivacyPage) }
] as const;

// Public pages outside the article layout. The sign-in page carries no meta
// description today, so only its title and, when present, its description are measured.
const UTILITY_PAGES = [
	{ name: 'contact', path: '/contact', requireDescription: true, render: () => render(ContactPage, { props: { data: { canonical: null, locale: 'en' as const, optInText: 'I agree to be contacted.', sent: false }, form: null } }) },
	{ name: 'sign in', path: '/login', requireDescription: false, render: () => render(LoginPage, { props: { data: { canonical: null, locale: 'en' as const } } }) },
	{ name: 'money calculator', path: YOUTUBE_MONEY_CALCULATOR.path, requireDescription: true, render: () => render(CalculatorPage, { props: { data: articleData } }) },
	{ name: 'comment finder', path: YOUTUBE_COMMENT_SEARCHER.path, requireDescription: true, render: () => render(SearcherPage, { props: { data: { ...articleData, search: null, allowance: { ok: true as const, allowance: { used: 0, limit: 3, tier: 'visitor' as const } } } } }) }
] as const;

// Search results cut a longer title or snippet off mid-phrase.
const MAX_TITLE_LENGTH = 60;
const MAX_DESCRIPTION_LENGTH = 160;

function expectSearchResultLengths(head: string, requireDescription = true) {
	const title = head.match(/<title>(.*?)<\/title>/)?.[1];
	const description = attribute(head, 'name', 'description', 'content');
	expect(title, 'missing <title>').toBeDefined();
	if (requireDescription) expect(description, 'missing meta description').toBeDefined();
	expect((title ?? '').length, `title is ${(title ?? '').length} characters: ${title}`).toBeLessThanOrEqual(MAX_TITLE_LENGTH);
	expect((description ?? '').length, `description is ${(description ?? '').length} characters: ${description}`).toBeLessThanOrEqual(MAX_DESCRIPTION_LENGTH);
}

test.each([...PAGES, ...LEGAL_PAGES, ...UTILITY_PAGES])(
	'$name keeps its title and meta description inside search-result limits',
	(page) => expectSearchResultLengths(page.render().head, 'requireDescription' in page ? page.requireDescription : true)
);

test('the length guard renders every page in the sitemap', () => {
	const guarded = [...PAGES, ...LEGAL_PAGES, ...UTILITY_PAGES].map(({ path }) => path as string).sort();
	expect(guarded).toEqual([...PUBLIC_PAGES].sort());
});

test('the routine guide keeps its visible headline apart from the short search title', () => {
	const { head, body } = render(RoutineGuide, { props: { data: articleData } });
	expect(COMMENT_REVIEW_ROUTINE.metaTitle).not.toBe(COMMENT_REVIEW_ROUTINE.title);
	expect(body).toContain(`<h1>${COMMENT_REVIEW_ROUTINE.title}</h1>`);
	expect(head).toContain(`<title>${COMMENT_REVIEW_ROUTINE.metaTitle} | Moderaty</title>`);
	expect(attribute(head, 'property', 'og:title', 'content')).toBe(`${COMMENT_REVIEW_ROUTINE.metaTitle} | Moderaty`);
	expect(attribute(head, 'name', 'twitter:title', 'content')).toBe(`${COMMENT_REVIEW_ROUTINE.metaTitle} | Moderaty`);
	const schema = JSON.parse(head.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)?.[1] ?? 'null');
	expect(schema.headline).toBe(COMMENT_REVIEW_ROUTINE.title);
});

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

test('the homepage FAQ structured data mirrors the homepage FAQ constant', () => {
	const { head } = render(Homepage, { props: { data: pageData('/') } });
	const faq = [...head.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
		.map(([, json]) => JSON.parse(json) as { '@type': string; mainEntity?: unknown })
		.find((entry) => entry['@type'] === 'FAQPage');
	expect(faq?.mainEntity).toEqual(HOMEPAGE_FAQ_ENTRIES.map(({ q, a }) => ({
		'@type': 'Question',
		name: q,
		acceptedAnswer: { '@type': 'Answer', text: a }
	})));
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

test('pricing FAQ structured data mirrors the pricing FAQ constant', () => {
	const { head } = render(Pricing);
	const faq = [...head.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
		.map(([, json]) => JSON.parse(json) as { '@type': string; mainEntity?: unknown })
		.find((entry) => entry['@type'] === 'FAQPage');
	expect(faq?.mainEntity).toEqual(PRICING_FAQ_ENTRIES.map(({ q, a }) => ({
		'@type': 'Question',
		name: q,
		acceptedAnswer: { '@type': 'Answer', text: a }
	})));
});

const ARTICLES = [
	{ name: 'hate comments', body: () => render(HateArticle, { props: { data: articleData } }).body, path: HATE_COMMENTS.path, edition: HATE_COMMENTS_EDITION },
	{ name: 'spam comments', body: () => render(SpamArticle, { props: { data: articleData } }).body, path: SPAM_COMMENTS.path, edition: SPAM_COMMENTS_EDITION },
	{ name: 'comment review routine', body: () => render(RoutineGuide, { props: { data: articleData } }).body, path: COMMENT_REVIEW_ROUTINE.path, edition: COMMENT_REVIEW_ROUTINE_EDITION },
	{ name: 'moderation guide', body: () => render(ModerationGuide, { props: { data: articleData } }).body, path: MODERATION_GUIDE.path, edition: MODERATION_GUIDE_EDITION },
	{ name: 'comment settings guide', body: () => render(SettingsGuide, { props: { data: articleData } }).body, path: COMMENT_SETTINGS_GUIDE.path, edition: COMMENT_SETTINGS_GUIDE_EDITION },
	{ name: 'CommentShark comparison', body: () => render(CommentSharkComparison, { props: { data: articleData } }).body, path: COMMENTSHARK_COMPARISON.path, edition: COMMENTSHARK_COMPARISON_EDITION },
	{ name: 'YouTube Studio comparison', body: () => render(StudioComparison, { props: { data: articleData } }).body, path: YOUTUBE_STUDIO_COMPARISON.path, edition: YOUTUBE_STUDIO_COMPARISON_EDITION },
	{ name: 'OpenAI key guide', body: () => render(OpenAiKeyGuide, { props: { data: articleData } }).body, path: OPENAI_KEY_GUIDE.path, edition: OPENAI_KEY_GUIDE_EDITION }
] as const;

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

const jsonLdBlocks = (head: string) =>
	[...head.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(([, json]) => JSON.parse(json) as Record<string, unknown>);

const countWords = (text: string) => text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

test.each([...ARTICLE_RENDERS.map((item) => item.path), GUIDES_INDEX.path])('%s is listed in the sitemap and llms index and registered as a public route', (path) => {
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

test.each(PAGES)('$name has a title, a meta description, and at least one structured-data block', ({ render: renderPage }) => {
	const { head } = renderPage();
	expect(head).toMatch(/<title>[^<]+<\/title>/);
	expect(attribute(head, 'name', 'description', 'content')).toBeTruthy();
	expect(jsonLdBlocks(head).length).toBeGreaterThan(0);
});

test.each(PAGES)('$name has exactly one top-level heading', ({ render: renderPage }) => {
	expect(renderPage().body.match(/<h1\b/g)?.length ?? 0).toBe(1);
});

test.each(PAGES)('$name labels each landmark with an element that exists on the page', ({ render: renderPage }) => {
	const { body } = renderPage();
	const ids = idsIn(body);
	for (const [, labels] of body.matchAll(/aria-labelledby="([^"]+)"/g)) {
		for (const id of labels.split(/\s+/)) expect(ids.has(id)).toBe(true);
	}
});

test.each(PAGES)('$name tables have captions and scoped header cells', ({ render: renderPage }) => {
	for (const [table] of renderPage().body.matchAll(/<table\b[\s\S]*?<\/table>/g)) {
		expect(table).toMatch(/<caption\b/);
		for (const [header] of table.matchAll(/<th\b[^>]*>/g)) expect(header).toMatch(/\bscope="/);
	}
});

test('the homepage opens with the hero, then the regulars, then the explainer', () => {
	const hero = homepageBody.indexOf('id="top"');
	const regulars = homepageBody.indexOf('id="regulars"');
	const explainer = homepageBody.indexOf('id="how-it-works"');
	expect(hero).toBeGreaterThan(-1);
	expect(regulars).toBeGreaterThan(hero);
	expect(explainer).toBeGreaterThan(regulars);
});

test('the homepage hero links to sign-in and pricing', () => {
	const hero = homepageBody.split('id="top"')[1]?.split('</section>')[0] ?? '';
	expect(hero).toContain('href="/login"');
	expect(hero).toContain('href="/pricing"');
});

test('how it works FAQ schema has one question per visible FAQ item', () => {
	const { body, head } = render(HowItWorks, { props: { data: pageData('/how-it-works/') } });
	const section = body.split('id="faq"')[1]?.split('</section>')[0] ?? '';
	const items = section.match(/<details\b/g)?.length ?? 0;
	const faq = jsonLdBlocks(head).find((entry) => entry['@type'] === 'FAQPage');
	expect(items).toBeGreaterThan(0);
	expect(faq?.mainEntity).toHaveLength(items);
});

test('every FAQ entry has a question and an answer', () => {
	for (const entry of [...HOMEPAGE_FAQ_ENTRIES, ...PRICING_FAQ_ENTRIES]) {
		expect(entry.q.trim().length).toBeGreaterThan(0);
		expect(entry.a.trim().length).toBeGreaterThan(0);
	}
});

test.each(ARTICLE_RENDERS)('$title is described by a BlogPosting with its own address and the byline author', ({ title, path, render: renderArticle }) => {
	const posting = jsonLdBlocks(renderArticle().head).find((entry) => entry['@type'] === 'BlogPosting');
	expect(posting?.headline).toBe(title);
	expect(posting?.url).toBe(new URL(path, ORIGIN).href);
	expect(posting?.author).toEqual({ '@type': 'Person', name: BLOG_AUTHOR.name });
	for (const field of ['datePublished', 'dateModified', 'reviewedBy', 'lastReviewed']) expect(posting).not.toHaveProperty(field);
});

test.each(ARTICLE_RENDERS)('$title reading text leaves out the contents navigation', ({ render: renderArticle }) => {
	const body = renderArticle().body;
	expect(countWords(readingText(body))).toBeLessThan(countWords(visibleText(body)));
});

test('the two long-form articles link to each other', () => {
	expect(render(HateArticle, { props: { data: articleData } }).body).toContain(`href="${SPAM_COMMENTS.path}"`);
	expect(render(SpamArticle, { props: { data: articleData } }).body).toContain(`href="${HATE_COMMENTS.path}"`);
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

test.each(ARTICLES)('$name reports the reading time its text supports and a machine-readable update date', ({ body: renderBody, edition }) => {
	const body = renderBody().split('<article')[1].split('</article>')[0];
	expect(edition.updated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	const words = readingText(body).split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
	const minutes = Math.max(1, Math.ceil(words / 200));
	expect(edition.readingMinutes).toBe(minutes);
	expect(body).toContain(`<time datetime="${edition.updated}">`);
});
