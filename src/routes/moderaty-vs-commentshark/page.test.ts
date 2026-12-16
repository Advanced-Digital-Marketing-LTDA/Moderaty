import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import Page from './+page.svelte';
import Footer from '$lib/components/landing/Footer.svelte';
import { visibleText } from '../blogs/article-text';
import {
	COMMENTSHARK_COMPARISON,
	COMMENTSHARK_SOURCES,
	MODERATY_PLANS
} from '$lib/blogs/commentshark-comparison';
import { INCLUDED_COMMENTS, MONTHLY_PLAN_USD } from '$lib/landing/cost';
import { TOP_UP_BUNDLES_COPY } from '$lib/landing/plans';
import { PUBLIC_BLOG_ROUTE_IDS, PUBLIC_PAGES, canonicalUrl, llmsTxt, sitemapXml } from '$lib/server/siteIndex';

vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'https://preview.example' } }));

const data = { siteOrigin: 'https://preview.example', canonical: null, locale: 'en' as const };
const pageUrl = `https://preview.example${COMMENTSHARK_COMPARISON.path}`;
const rendered = () => render(Page, { props: { data } });
const text = (html: string) => visibleText(html).replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const rowsOf = (html: string, captionId: string) => {
	const table = html.match(new RegExp(`<table>\\s*<caption id="${captionId}">.*?</table>`, 's'))?.[0] ?? '';
	return [...table.matchAll(/<tbody>(.*?)<\/tbody>/gs)].flatMap(([, body]) => [...body.matchAll(/<tr>(.*?)<\/tr>/gs)].map(([, row]) => row));
};

test('the comparison page is a public, sitemap-listed page that survives a database outage', () => {
	expect(COMMENTSHARK_COMPARISON.path).toBe('/moderaty-vs-commentshark/');
	expect(PUBLIC_PAGES).toContain(COMMENTSHARK_COMPARISON.path);
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain('/moderaty-vs-commentshark');
	expect(sitemapXml()).toContain(`<loc>${pageUrl}</loc>`);
	expect(llmsTxt()).toContain(`](${pageUrl})`);
	expect(canonicalUrl(COMMENTSHARK_COMPARISON.path)).toBeNull();
});

test('the footer links to the comparison page so it is reachable from every public page', () => {
	expect(render(Footer).body).toMatch(/<a href="\/moderaty-vs-commentshark\/" class="footer-link[^"]*">Moderaty vs CommentShark<\/a>/);
});

test("Moderaty's own prices come from the plan constants, not from copy on this page", () => {
	const rows = rowsOf(rendered().body, 'moderaty-plans-caption');
	const flat = rows.map((row) => text(row));
	expect(flat.join(' ')).toContain(`$${MONTHLY_PLAN_USD} a month`);
	expect(flat.join(' ')).toContain(`${INCLUDED_COMMENTS} AI classifications`);
	expect(flat.join(' ')).toContain(TOP_UP_BUNDLES_COPY);
	expect(MODERATY_PLANS.map((plan) => plan.name)).toEqual(['Self-hosted', 'Hosted monthly', 'Top-up credits', 'Lifetime']);
	const centsEach = (MONTHLY_PLAN_USD * 100) / INCLUDED_COMMENTS;
	expect(text(rendered().body)).toContain(`${+centsEach.toFixed(2)}¢ per comment on the monthly plan`);
});

test('every CommentShark source is an https link opened safely', () => {
	const { body } = rendered();
	for (const source of Object.values(COMMENTSHARK_SOURCES)) {
		expect(source.href).toMatch(/^https:\/\/www\.commentshark\.com\//);
		expect(body).toContain(`<a href="${source.href}" target="_blank" rel="noopener noreferrer">${source.label}</a>`);
	}
});
