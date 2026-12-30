import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import Page from './+page.svelte';
import { YOUTUBE_MONEY_CALCULATOR } from '$lib/tools/youtube-money-content';
import { PUBLIC_BLOG_ROUTE_IDS, llmsTxt, sitemapXml } from '$lib/server/siteIndex';

vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'https://preview.example' } }));

const data = { siteOrigin: 'https://preview.example', canonical: null, locale: 'en' as const };
const rendered = () => render(Page, { props: { data } });
const articleUrl = `https://preview.example${YOUTUBE_MONEY_CALCULATOR.path}`;

test('the page has its own canonical URL', () => {
	const { head } = rendered();
	expect(head).toContain(`<link rel="canonical" href="${articleUrl}"`);
});

test('before any submit the result area shows no error', () => {
	const { body } = rendered();
	expect(body).not.toContain('role="alert"');
});

test('the page links only to site-relative pages and the cited YouTube sources', () => {
	const { body } = rendered();
	expect(body).not.toMatch(/href="https:\/\/moderaty\.com/);
	expect(body).toContain('href="https://support.google.com/youtube/answer/72902"');
});

test('the calculator is listed in the sitemap, llms.txt and the blog route list', () => {
	expect(sitemapXml()).toContain(`<loc>${articleUrl}</loc>`);
	expect(llmsTxt()).toContain(`](${articleUrl})`);
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain('/tools/youtube-money-calculator');
});

test('the page source makes no network calls', () => {
	const source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	expect(source).not.toMatch(/\bfetch\(/);
});

const pageSource = () => readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');

test('results are a focus target and not a live region that re-reads the whole block', () => {
	const { body } = rendered();
	expect(body).toMatch(/class="results[^"]*" tabindex="-1"/);
	expect(body).not.toContain('aria-live="polite"');
});

test('RPM figures use the RPM formatter, so typed decimals are shown rather than rounded to cents', () => {
	const source = pageSource();
	expect(source).not.toMatch(/formatUsd\((row\.stream\.rpm|run\.outputs\.blendedRpm|nicheResult\.run\.rpm(Low|High))\)/);
	expect(source).toMatch(/formatRpm\(row\.stream\.rpm\)/);
});

test('the submit handler reports unexpected failures and shows a generic message', () => {
	const source = pageSource();
	// Anchored to a live statement at line start, so commented-out code cannot satisfy it.
	expect(source).toMatch(/^\s*run = guardUnexpected\(/m);
	expect(source).toContain("console.error('YouTube money calculator: submit failed'");
});

test('labels and fields match both ways, so every field is named', () => {
	const { body } = rendered();
	const targets = [...body.matchAll(/<label[^>]* for="([^"]+)"/g)].map((match) => match[1]);
	expect(targets.length).toBeGreaterThan(5);
	for (const id of targets) expect(body, id).toContain(`id="${id}"`);
	// The content-type radios are named by the label that wraps them.
	const fields = [...body.matchAll(/<(?:input|select)\b[^>]*>/g)].map((match) => match[0]).filter((tag) => !tag.includes('type="radio"'));
	for (const tag of fields) expect(targets, tag).toContain(tag.match(/ id="([^"]+)"/)?.[1]);
});

test('the content type is three real radios in a segmented group', () => {
	const { body } = rendered();
	expect((body.match(/type="radio"/g) ?? []).length).toBe(3);
	expect(body).toMatch(/class="choice segmented[^"]*"/);
});

test('the niche estimate is a collapsed details block, not an open section of the form', () => {
	const { body } = rendered();
	expect(body).toMatch(/<details class="niche[^"]*"(?![^>]*\bopen\b)[^>]*>/);
	expect(body).toContain("Don't know your RPM? Estimate it from a niche CPM");
});

test('the Moderaty block is an aside with one button-style link to sign in and a plain pricing link', () => {
	const { body } = rendered();
	expect(body).toMatch(/<aside class="closing[^"]*"/);
	expect(body).toMatch(/class="cta[^"]*" href="\/login"/);
	expect(body).toContain('href="/pricing"');
});

test('every external link opens in a new tab with rel noopener', () => {
	const anchors = [...rendered().body.matchAll(/<a\b[^>]*href="https?:\/\/[^"]*"[^>]*>/g)].map((match) => match[0]);
	expect(anchors.length).toBeGreaterThan(6);
	for (const anchor of anchors) {
		expect(anchor).toContain('target="_blank"');
		expect(anchor).toContain('rel="noopener"');
	}
});
