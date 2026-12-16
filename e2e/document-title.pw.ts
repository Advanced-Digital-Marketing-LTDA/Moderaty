import { test, expect } from './support/fixture';

// MSG-4: every public document must carry exactly one <title>, in the raw
// server response as well as after client-side navigation. The route list
// comes from the served sitemap, so new public pages are covered as soon as
// they are added to PUBLIC_PAGES.
const titleCount = (html: string) => html.match(/<title[\s>]/g)?.length ?? 0;

test('every sitemap route serves exactly one <title> in its raw HTML', async ({ app, request }) => {
	const sitemap = await (await request.get(`${app.baseURL}/sitemap.xml`)).text();
	const paths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => new URL(loc).pathname);
	expect(paths.length).toBeGreaterThan(0);
	for (const path of paths) {
		const response = await request.get(`${app.baseURL}${path}`);
		expect(response.status(), path).toBe(200);
		expect(titleCount(await response.text()), path).toBe(1);
	}
});

test('a 404 response serves exactly one <title>', async ({ app, request }) => {
	const response = await request.get(`${app.baseURL}/this-page-does-not-exist/`);
	expect(response.status()).toBe(404);
	expect(titleCount(await response.text())).toBe(1);
});

test('client-side navigation leaves exactly one <title> in the document', async ({ app, page }) => {
	await page.goto(`${app.baseURL}/`);
	await page.locator('a[href="/pricing"]').first().click();
	await page.waitForURL(/\/pricing$/);
	await expect(page.locator('head title')).toHaveCount(1);
	await expect(page).toHaveTitle(/Pricing/);
	await page.locator('a[href="/contact"]').first().click();
	await page.waitForURL(/\/contact$/);
	await expect(page.locator('head title')).toHaveCount(1);
	await expect(page).toHaveTitle(/Contact/);
});
