import { test, expect } from './support/fixture';
import { MODERATION_GUIDE } from '../src/lib/blogs/moderation-guide';

for (const viewport of [
	{ name: 'desktop', width: 1536, height: 1000 },
	{ name: 'mobile', width: 390, height: 844 }
]) {
	test(`moderation guide renders semantic content and working links on ${viewport.name}`, async ({ app, page }) => {
		await page.setViewportSize({ width: viewport.width, height: viewport.height });
		const response = await page.goto(`${app.baseURL}/guides/youtube-comment-moderation/`);
		expect(response?.status()).toBe(200);
		// Copy lives in MODERATION_GUIDE; the test checks the page uses it, not the wording.
		await expect(page).toHaveTitle(`${MODERATION_GUIDE.title} | Moderaty`);
		const article = page.locator('article.blog-article');
		const heading = article.getByRole('heading', { level: 1 });
		await expect(heading).toHaveText(MODERATION_GUIDE.title);
		const box = await heading.boundingBox();
		expect(box?.height).toBeGreaterThan(10);
		expect(await article.locator('ol > li').count()).toBeGreaterThan(1);
		const table = article.getByRole('table');
		await expect(table).toHaveCount(1);
		await expect(table.locator('caption')).not.toBeEmpty();
		await expect(table.getByRole('columnheader')).toHaveCount(2);
		await expect(table.getByRole('rowheader')).toHaveCount(4);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
		if (viewport.name === 'mobile') {
			const contents = article.locator('.mobile-contents');
			// The link closes the disclosure from a click handler, which exists only after hydration.
			await page.waitForLoadState('networkidle');
			await contents.locator('summary').click();
			await contents.locator('a[href="#native-settings"]').click();
			await expect(contents).not.toHaveAttribute('open', '');
			await expect(article.locator('#native-settings')).toBeInViewport();
		}
		const homepageLinks = await article.locator('a[href^="/#"]').evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
		expect(homepageLinks).toHaveLength(2);
		// Follow each link the way a reader does: click it on the guide page.
		for (const href of homepageLinks) {
			await page.goto(`${app.baseURL}${MODERATION_GUIDE.path}`);
			await page.waitForLoadState('networkidle');
			await article.locator(`a[href="${href}"]`).first().click();
			await expect(page).toHaveURL(new URL(href, app.baseURL).href);
			await expect(page.locator(new URL(href, app.baseURL).hash)).toBeInViewport();
		}
	});
}
