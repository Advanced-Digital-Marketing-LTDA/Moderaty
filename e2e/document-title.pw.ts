import fc from 'fast-check';
import type { APIRequestContext } from '@playwright/test';
import { test, expect } from './support/fixture';

// The route list comes from the served sitemap, so new public pages are
// covered as soon as they are added to PUBLIC_PAGES.
async function publicPaths(request: APIRequestContext, baseURL: string) {
	const sitemap = await (await request.get(`${baseURL}/sitemap.xml`)).text();
	const paths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => new URL(loc ?? '').pathname);
	expect(paths.length).toBeGreaterThan(0);
	return paths;
}

/** The one title in the HTML the server sent. */
function onlyTitle(html: string, path: string) {
	expect(html.match(/<title[\s>]/g) ?? [], path).toHaveLength(1);
	const title = /<title[^>]*>([^<]*)</.exec(html)?.[1]?.trim() ?? '';
	expect(title, path).not.toBe('');
	return title;
}

test('every public page is served with one title of its own', async ({ app, request }) => {
	test.setTimeout(600_000);
	const paths = await publicPaths(request, app.baseURL);
	// Every page in each case, in any order: a title must not depend on what was served before it.
	await fc.assert(
		fc.asyncProperty(fc.shuffledSubarray(paths, { minLength: paths.length }), async (order) => {
			const titles = new Set<string>();
			for (const path of order) {
				const response = await request.get(`${app.baseURL}${path}`);
				expect(response.status(), path).toBe(200);
				titles.add(onlyTitle(await response.text(), path));
			}
			expect(titles.size).toBe(paths.length);
		}),
		{ numRuns: 100 }
	);
});

test('an address that does not exist is a 404 with one title', async ({ app, request }) => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.stringMatching(/^zq[a-z0-9-]{1,12}$/), { minLength: 1, maxLength: 3 }), fc.constantFrom('', '/'), async (parts, slash) => {
			const path = `/${parts.join('/')}${slash}`;
			const response = await request.get(`${app.baseURL}${path}`);
			expect(response.status(), path).toBe(404);
			onlyTitle(await response.text(), path);
		}),
		{ numRuns: 100 }
	);
});

test('moving between pages by link always leaves the one title the next page is served with', async ({ app, page, request }) => {
	test.setTimeout(600_000);
	const known = new Set(await publicPaths(request, app.baseURL));
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto(`${app.baseURL}/`);
	await page.waitForLoadState('networkidle');
	// A full load would pass without the client-side navigation this is about.
	await page.evaluate(() => Object.assign(window, { stayed: true }));
	await fc.assert(
		fc.asyncProperty(fc.array(fc.nat(), { minLength: 2, maxLength: 4 }), async (picks) => {
			for (const pick of picks) {
				const here = new URL(page.url()).pathname;
				const links = page.locator('footer a[href^="/"]');
				const hrefs = await links.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href') ?? ''));
				const reachable = hrefs.flatMap((href, index) => (known.has(href) && href !== here ? [{ href, index }] : []));
				const next = reachable[pick % reachable.length];
				if (!next) throw new Error(`no link leads on from ${here}`);
				// Brings the footer into view at once, without waiting out the smooth scroll of the last move.
				await links.nth(next.index).evaluate((link) => link.scrollIntoView({ behavior: 'instant', block: 'center' }));
				await links.nth(next.index).click();
				await page.waitForURL(`${app.baseURL}${next.href}`);
				await expect(page.locator('head title')).toHaveCount(1);
				const served = onlyTitle(await (await request.get(`${app.baseURL}${next.href}`)).text(), next.href);
				await expect.poll(() => page.evaluate(() => document.head.querySelector('title')?.innerHTML.trim())).toBe(served);
				expect(await page.evaluate(() => 'stayed' in window)).toBe(true);
			}
		}),
		{ numRuns: 100 }
	);
});
