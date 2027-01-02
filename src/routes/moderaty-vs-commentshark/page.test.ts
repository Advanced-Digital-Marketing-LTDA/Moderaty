import * as fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { INCLUDED_COMMENTS, MONTHLY_PLAN_USD } from '$lib/landing/cost';
import { PUBLIC_BLOG_ROUTE_IDS, PUBLIC_PAGES, canonicalUrl, llmsTxt, sitemapXml } from '$lib/server/siteIndex';
import { COMMENTSHARK_COMPARISON, COMMENTSHARK_SOURCES } from '$lib/blogs/commentshark-comparison';

const env = vi.hoisted(() => ({ APP_URL: 'https://preview.example' }));
vi.mock('$env/dynamic/private', () => ({ env }));

// The page under chosen hosted-plan figures, with everything derived from them rebuilt.
async function renderWith(price: number, comments: number) {
	vi.resetModules();
	vi.doMock('$lib/landing/cost', async (importOriginal) => ({
		...(await importOriginal<typeof import('$lib/landing/cost')>()),
		MONTHLY_PLAN_USD: price,
		INCLUDED_COMMENTS: comments
	}));
	const { render } = await import('svelte/server');
	const { default: Page } = await import('./+page.svelte');
	const { body } = render(Page, { props: { data: { siteOrigin: env.APP_URL, canonical: null, locale: 'en' } } });
	vi.doUnmock('$lib/landing/cost');
	return body.replaceAll('<!---->', '');
}

test('the comparison is listed for search engines under any origin and needs no database', () => {
	fc.assert(
		fc.property(fc.domain(), (host) => {
			env.APP_URL = `https://${host}`;
			const url = `${env.APP_URL}${COMMENTSHARK_COMPARISON.path}`;
			expect(sitemapXml()).toContain(`<loc>${url}</loc>`);
			expect(llmsTxt()).toContain(`](${url})`);
			expect(canonicalUrl(COMMENTSHARK_COMPARISON.path)).toBeNull();
		})
	);
	expect(PUBLIC_PAGES).toContain(COMMENTSHARK_COMPARISON.path);
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain(COMMENTSHARK_COMPARISON.path.replace(/\/$/, ''));
});

test('Moderaty’s own figures follow the plan constants, and every cited source is linked', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 200, max: 999 }), fc.integer({ min: 2000, max: 100_000 }), async (price, comments) => {
			const body = await renderWith(price, comments);
			expect(body).toContain(`$${price} a month`);
			expect(body).toContain(`${comments} AI classifications`);
			expect(body).toContain(`which is ${+((price * 100) / comments).toFixed(2)}¢ per comment`);
			// No mention of the plan is left behind at another figure.
			expect(body).not.toContain(`$${MONTHLY_PLAN_USD} a month`);
			expect(body).not.toMatch(new RegExp(`(?<!\\d)${INCLUDED_COMMENTS} AI classifications`));
			// A blank or broken date reads "Invalid Date" in the byline.
			const dates = [...body.matchAll(/<time datetime="([^"]*)"/g)].map(([, date]) => date);
			expect(dates.length).toBeGreaterThan(0);
			for (const date of dates) expect(Date.parse(date), date).not.toBeNaN();
			for (const { href } of Object.values(COMMENTSHARK_SOURCES)) {
				expect(href).toMatch(/^https:\/\//);
				expect(body).toContain(`href="${href}"`);
			}
		}),
		{ numRuns: 100 }
	);
});
