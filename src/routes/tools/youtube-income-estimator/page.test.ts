import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { withoutHtmlComments } from '../../blogs/article-text';
import Page from './+page.svelte';
import Calculator from '../youtube-money-calculator/+page.svelte';
import { YOUTUBE_MONEY_CALCULATOR } from '$lib/tools/youtube-money-content';
import { PUBLIC_BLOG_ROUTE_IDS, PUBLIC_PAGES, llmsTxt, sitemapXml } from '$lib/server/siteIndex';

const env = vi.hoisted(() => ({ APP_URL: 'https://preview.example' }));
vi.mock('$env/dynamic/private', () => ({ env }));

const ESTIMATOR_PATH = '/tools/youtube-income-estimator/';

test('the retired estimator URL serves the calculator, naming the calculator URL as canonical, and is not listed', () => {
	fc.assert(
		fc.property(fc.domain(), (host) => {
			env.APP_URL = `https://${host}`;
			const data = { siteOrigin: env.APP_URL, canonical: null, locale: 'en' as const };
			const retired = render(Page, { props: { data } });
			const current = render(Calculator, { props: { data } });
			expect(withoutHtmlComments(retired.body)).toBe(withoutHtmlComments(current.body));
			expect(retired.head).toContain(`<link rel="canonical" href="${env.APP_URL}${YOUTUBE_MONEY_CALCULATOR.path}"`);
			expect(retired.head).not.toContain(ESTIMATOR_PATH);
			expect(sitemapXml()).not.toContain(ESTIMATOR_PATH);
			expect(llmsTxt()).not.toContain(ESTIMATOR_PATH);
		}),
		{ numRuns: 100 }
	);
	// It still needs no database, so old links keep working through an outage.
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain(ESTIMATOR_PATH.slice(0, -1));
	expect(PUBLIC_PAGES).not.toContain(ESTIMATOR_PATH);
});
