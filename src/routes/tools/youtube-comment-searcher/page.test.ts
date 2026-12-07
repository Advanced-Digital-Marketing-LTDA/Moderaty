import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';

vi.mock('$app/state', () => ({ navigating: { to: null }, page: { url: new URL('https://preview.example/tools/youtube-comment-searcher/') } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'https://preview.example' } }));

import Page from './+page@.svelte';
import type { AllowanceState, SearchComment, SearchFailureKind, SearchState, SearchVideo } from '$lib/tools/commentSearchTypes';
import { FAILURE_COPY, SEARCH_BOX_COPY, SEARCHER_FAQ, VIDEO_LIMIT_COPY, YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';

const ORIGIN = 'https://preview.example';
const PAGE_URL = `${ORIGIN}${YOUTUBE_COMMENT_SEARCHER.path}`;
const VIDEO: SearchVideo = { id: 'jNQXAC9IVRw', title: 'Me at the zoo', channelTitle: 'jawed', thumbnailUrl: 'https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg', viewCount: 12345, commentCount: 3, commentsDisabled: false };
const COMMENT: SearchComment = { id: 'c1', isReply: false, author: '@zookeeper', avatarUrl: null, publishedAt: '2026-12-06T10:00:00Z', text: 'The elephants are the stars', likeCount: 4, replyCount: 2, url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw&lc=c1' };

const searchState = (overrides: Partial<SearchState>): SearchState => ({ input: VIDEO.id, video: VIDEO, query: null, results: null, failure: null, ...overrides });
type PageSearch = Parameters<typeof Page>[1]['data']['search'];
const FRESH: AllowanceState = { ok: true, allowance: { used: 0, limit: 3, tier: 'visitor' } };
const rendered = (search: SearchState | null, allowance: AllowanceState = FRESH) =>
	render(Page, { props: { data: { siteOrigin: ORIGIN, canonical: null, locale: 'en' as const, search: search as PageSearch, allowance } } });

function jsonLd(head: string): { '@graph': Record<string, unknown>[] } {
	const raw = head.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
	if (!raw) throw new Error('no JSON-LD block');
	return JSON.parse(raw.replace(/\\u003c/g, '<'));
}

test('the page has its own short title, canonical URL and the finder as its H1', () => {
	const { head, body } = rendered(null);
	expect(head).toContain(`<title>${YOUTUBE_COMMENT_SEARCHER.metaTitle.replaceAll('&', '&amp;')} | Moderaty</title>`);
	expect(head).toContain(`<link rel="canonical" href="${PAGE_URL}"`);
	expect(body).toMatch(new RegExp(`<h1[^>]*>${YOUTUBE_COMMENT_SEARCHER.title.replaceAll('&', '&amp;')}</h1>`));
	expect(body.match(/<h1[\s>]/g)).toHaveLength(1);
});

test('the page sits in the site layout, with the Moderaty mark before the wordmark at the top left', () => {
	const { body } = rendered(null);
	const nav = body.match(/<header class="nav[\s\S]*?<\/header>/)?.[0] ?? '';
	expect(nav).toMatch(/<a href="\/#top" class="wordmark[^"]*with-mark[^"]*"[^>]*>(?:<!--[^>]*-->)?<svg class="logo-mark[^"]*"[\s\S]*?<\/svg>(?:<!--[^>]*-->)?Moderaty<\/a>/);
	expect(body).toContain('id="blog-content"');
});

test('the JSON-LD carries a free WebApplication and an FAQPage matching the visible questions', () => {
	const { head, body } = rendered(null);
	const graph = jsonLd(head)['@graph'];
	expect(graph.find((node) => node['@type'] === 'WebApplication')).toMatchObject({ url: PAGE_URL, applicationCategory: 'UtilitiesApplication', offers: { price: '0' } });
	const faq = graph.find((node) => node['@type'] === 'FAQPage') as { mainEntity: { name: string }[] };
	expect(faq.mainEntity.map((entry) => entry.name)).toEqual(SEARCHER_FAQ.map((entry) => entry.q));
	for (const entry of SEARCHER_FAQ) expect(body).toContain(`aria-label="Copy link to the question: ${entry.q}"`);
});

test('the FAQ is always open: every question is a heading with its answer under it, and no toggle', () => {
	const { body } = rendered(null);
	const faq = body.match(/<section class="faq[^"]*" id="faq">([\s\S]*?)<\/section>/)?.[1] ?? '';
	expect(faq).not.toBe('');
	expect(faq).not.toMatch(/<details|<summary/);
	for (const entry of SEARCHER_FAQ) {
		const at = faq.indexOf(`>${entry.q}</h3>`);
		expect(at).toBeGreaterThan(-1);
		expect(faq.indexOf(`>${entry.a}</p>`, at)).toBeGreaterThan(at);
		expect(faq).toContain(`aria-label="Copy link to the question: ${entry.q}"`);
	}
});

test('before a link the hero shows only the labeled link box and the paste button, with no scroll hint', () => {
	const { body } = rendered(null);
	expect(body).toContain('id="comment-search-link"');
	expect(body).toMatch(/<label for="comment-search-link"[^>]*>/);
	expect(body).toContain(SEARCH_BOX_COPY.urlLabel);
	expect(body).toContain(`aria-label="${SEARCH_BOX_COPY.pasteLabel}"`);
	expect(body).not.toContain('scroll-hint');
	expect(body).toContain(YOUTUBE_COMMENT_SEARCHER.subtitle);
	expect(body).not.toContain('id="comment-search-query"');
	expect(body).not.toContain('role="alert"');
});

test('the link form works without JavaScript: a GET to the page with v', () => {
	const { body } = rendered(null);
	expect(body).toMatch(new RegExp(`<form class="link-form[^"]*" method="GET" action="${YOUTUBE_COMMENT_SEARCHER.path}"`));
	expect(body).toMatch(/<input[^>]*id="comment-search-link"[^>]*name="v"|<input[^>]*name="v"[^>]*id="comment-search-link"/);
});

test('an invalid link shows its error under the link box, with the typed text kept', () => {
	const { body } = rendered({ input: 'hello world', video: null, query: null, results: null, failure: { kind: 'invalid_link' } });
	expect(body).toContain('role="alert"');
	expect(body).toContain(FAILURE_COPY.invalid_link.title);
	expect(body).toContain('href="#how-to-find"');
	expect(body).toContain('value="hello world"');
});

test('a loaded video swaps the link box for the video card and a labeled search box', () => {
	const { body } = rendered(searchState({}));
	expect(body).toContain(VIDEO.title);
	expect(body).toContain(VIDEO.thumbnailUrl);
	expect(body).toContain(`aria-label="${SEARCH_BOX_COPY.clearVideo(VIDEO.title)}"`);
	expect(body).toMatch(/<label for="comment-search-query"[^>]*>/);
	expect(body).toContain(`<input type="hidden" name="v" value="${VIDEO.id}"`);
	expect(body).toContain('value=""');
	expect(body).not.toContain('id="comment-search-link"');
	expect(body).not.toContain(YOUTUBE_COMMENT_SEARCHER.subtitle);
});

test('results list each comment with the count, and a load-more button while YouTube has more', () => {
	const { body } = rendered(searchState({ query: 'elephants', results: { comments: [COMMENT], nextPageToken: 'P2' } }));
	expect(body).toContain('1 comment matching "elephants" so far');
	expect(body).toContain(COMMENT.text);
	expect(body).toContain(COMMENT.author);
	expect(body).toContain(`aria-label="${SEARCH_BOX_COPY.loadMore}"`);
	expect(body).toMatch(/id="comment-search-query"[^>]*value="elephants"/);
});

test('the last page has no load-more button', () => {
	const { body } = rendered(searchState({ query: 'elephants', results: { comments: [COMMENT], nextPageToken: null } }));
	expect(body).toContain(COMMENT.text);
	expect(body).not.toContain(`aria-label="${SEARCH_BOX_COPY.loadMore}"`);
});

test('a search with no match shows the empty state, not an error', () => {
	const { body } = rendered(searchState({ query: 'giraffes', results: { comments: [], nextPageToken: null } }));
	expect(body).toContain(FAILURE_COPY.no_match.title);
	expect(body).not.toContain('role="alert"');
});

test('a first page with no match but more pages to come keeps the load-more button, not the empty state', () => {
	const { body } = rendered(searchState({ query: 'giraffes', results: { comments: [], nextPageToken: 'P2' } }));
	expect(body).toContain(`aria-label="${SEARCH_BOX_COPY.loadMore}"`);
	expect(body).not.toContain(FAILURE_COPY.no_match.title);
});

test('comments render unclamped on the server, so a reader without JavaScript sees the whole text', () => {
	const { body } = rendered(searchState({ query: 'elephants', results: { comments: [COMMENT], nextPageToken: null } }));
	const textTag = body.match(/<p class="text[^"]*"[^>]*>/)?.[0];
	expect(textTag).toBeDefined();
	expect(textTag).not.toContain('clamped');
	const css = compile(readFileSync(new URL('../../../lib/components/tools/comment-search/CommentCard.svelte', import.meta.url), 'utf8'), { filename: 'CommentCard.svelte' }).css?.code ?? '';
	const clampRule = css.split('}').find((rule) => /(?<!-webkit-)line-clamp:\s*5/.test(rule));
	expect(clampRule).toBeDefined();
	expect(clampRule?.split('{')[0]).toContain('.clamped');
});

test('the FAQ never promises a fixed number of results per load, since matching replies come with their thread', () => {
	const answer = SEARCHER_FAQ.find((item) => item.q === 'How many comments can I search?')?.a ?? '';
	expect(answer).not.toBe('');
	expect(answer).not.toMatch(/\d+ at a time/);
	expect(answer).toMatch(/repl/);
});

const FAILURES: SearchFailureKind[] = ['video_unavailable', 'comments_disabled', 'no_comments', 'youtube_refused', 'quota_exhausted', 'not_configured', 'failed', 'invalid_query'];

test.each(FAILURES)('a %s failure shows its own alert box', (kind) => {
	const { body } = rendered(searchState({ video: kind === 'video_unavailable' ? null : VIDEO, failure: { kind } }));
	expect(body).toContain('role="alert"');
	expect(body).toContain(FAILURE_COPY[kind].title);
	for (const other of FAILURES.filter((candidate) => FAILURE_COPY[candidate].title !== FAILURE_COPY[kind].title)) expect(body).not.toContain(FAILURE_COPY[other].title);
});

test('the rate-limit box says when the visitor can search again', () => {
	const { body } = rendered(searchState({ failure: { kind: 'rate_limited', retryAfterSeconds: 240 } }));
	expect(body).toContain(FAILURE_COPY.rate_limited.title);
	expect(body).toContain('You can search again in 4 minutes.');
	expect(body).not.toContain('{minutes}');
});

test('once the day’s videos are used up, the link box becomes a sign-up prompt to the pricing page', () => {
	const { body } = rendered(null, { ok: true, allowance: { used: 3, limit: 3, tier: 'visitor' } });
	expect(body).not.toContain('id="comment-search-link"');
	expect(body).toContain(VIDEO_LIMIT_COPY.visitorTitle);
	expect(body).toMatch(/<a class="btn[^"]*" href="\/pricing">Sign up to Moderaty to search more<\/a>/);
});

test('a refused fourth video shows the sign-up prompt, not an error box', () => {
	const { body } = rendered({ input: 'aaaaaaaaaa4', video: null, query: null, results: null, failure: { kind: 'video_limit' } }, { ok: true, allowance: { used: 3, limit: 3, tier: 'visitor' } });
	expect(body).not.toContain('id="comment-search-link"');
	expect(body).toContain(VIDEO_LIMIT_COPY.visitorTitle);
	expect(body).not.toContain('role="alert"');
});

test('a free account at its limit is offered a paid plan on the pricing page', () => {
	const { body } = rendered(null, { ok: true, allowance: { used: 3, limit: 3, tier: 'free' } });
	expect(body).not.toContain('id="comment-search-link"');
	const prompt = body.match(/<section class="limit-cta[\s\S]*?<\/section>/)?.[0] ?? '';
	expect(prompt).toContain(VIDEO_LIMIT_COPY.freeTitle);
	expect(prompt).toMatch(/<a class="btn[^"]*" href="\/pricing">Buy Moderaty to search more<\/a>/);
	expect(prompt).not.toContain(VIDEO_LIMIT_COPY.signUp);
});

test('a paid account at its limit is told when it resets, with no buy or sign-up link', () => {
	const { body } = rendered(null, { ok: true, allowance: { used: 25, limit: 25, tier: 'paid' } });
	expect(body).not.toContain('id="comment-search-link"');
	const prompt = body.match(/<section class="limit-cta[\s\S]*?<\/section>/)?.[0] ?? '';
	expect(prompt).toContain(VIDEO_LIMIT_COPY.accountTitle);
	expect(prompt).not.toContain('href="/pricing"');
});

test('a loaded video stays searchable at the limit', () => {
	const { body } = rendered(searchState({}), { ok: true, allowance: { used: 3, limit: 3, tier: 'visitor' } });
	expect(body).toContain('id="comment-search-query"');
	expect(body).not.toContain(VIDEO_LIMIT_COPY.visitorTitle);
});

test('an allowance that could not be read keeps the link box and shows the failure', () => {
	const { body } = rendered(null, { ok: false, failure: { kind: 'failed' } });
	expect(body).toContain('id="comment-search-link"');
	expect(body).toContain('role="alert"');
	expect(body).toContain(FAILURE_COPY.failed.title);
});

test('a refused video whose allowance could not be read shows the failure, not a guessed sign-up prompt', () => {
	const { body } = rendered({ input: 'aaaaaaaaaa4', video: null, query: null, results: null, failure: { kind: 'video_limit' } }, { ok: false, failure: { kind: 'failed' } });
	expect(body).not.toContain('class="limit-cta');
	expect(body).toContain('role="alert"');
	expect(body).toContain(FAILURE_COPY.failed.title);
});
