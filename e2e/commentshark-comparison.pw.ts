import { test, expect } from './support/fixture';

const path = '/moderaty-vs-commentshark/';

for (const viewport of [
	{ name: 'desktop', width: 1536, height: 1000 },
	{ name: 'mobile', width: 390, height: 844 }
]) {
	test(`the CommentShark comparison opens its sources safely and fits the screen on ${viewport.name}`, async ({ app, page }) => {
		await page.setViewportSize({ width: viewport.width, height: viewport.height });
		const response = await page.goto(`${app.baseURL}${path}`);
		expect(response?.status()).toBe(200);
		const article = page.locator('article.blog-article');
		const sources = article.locator('#sources ~ ul').first().getByRole('link');
		expect(await sources.count()).toBeGreaterThan(0);
		for (const rel of await sources.evaluateAll((links) => links.map((link) => link.getAttribute('rel')))) expect(rel).toBe('noopener noreferrer');

		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
	});
}
