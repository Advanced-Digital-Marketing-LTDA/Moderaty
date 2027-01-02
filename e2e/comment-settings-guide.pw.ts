import fc from 'fast-check';
import { test, expect } from './support/fixture';
import { expectSafeOutsideLinks, expectWorkingContents, goBackTo, openPage, resizePage, widthArb } from './support/pages';

const path = '/guides/youtube-comment-moderation-settings/';
// The APP_URL that support/server.mjs gives the app.
const siteOrigin = 'https://moderaty.invalid';

test('the settings guide can be found, navigated and read at any width', async ({ app, page }) => {
	test.setTimeout(600_000);
	const index = `${app.baseURL}/guides/`;
	await openPage(page, index, 1440);
	await fc.assert(
		fc.asyncProperty(widthArb(1440), fc.array(fc.nat(), { minLength: 1, maxLength: 3 }), async (width, picks) => {
			await goBackTo(page, index, page.locator(`a[href="${path}"]`));
			await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${siteOrigin}/guides/`);
			await resizePage(page, width);
			await page.locator(`a[href="${path}"]`).click();
			await expect(page).toHaveURL(`${app.baseURL}${path}`);
			// Checked on the page the click led to, without a reload.
			await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${siteOrigin}${path}`);
			await page.waitForLoadState('networkidle');
			await resizePage(page, width);
			await expectSafeOutsideLinks(page.locator('article.blog-article a[href^="https://"]'));
			await expectWorkingContents(page, picks);
		}),
		{ numRuns: 100 }
	);
});

test('a table too wide for the screen can be scrolled with the keyboard alone', async ({ app, page }) => {
	test.setTimeout(600_000);
	let scrolled = 0;
	await openPage(page, `${app.baseURL}${path}`, 480);
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 320, max: 480 }), async (width) => {
			await resizePage(page, width);
			const regions = await page.locator('article.blog-article').getByRole('region').all();
			expect(regions.length).toBeGreaterThan(0);
			for (const region of regions) {
				await region.focus();
				await expect(region).toBeFocused();
				if (await region.evaluate((element) => element.scrollWidth <= element.clientWidth)) continue;
				await region.evaluate((element) => element.scrollTo({ left: 0, behavior: 'instant' }));
				await page.keyboard.press('ArrowRight');
				await expect.poll(() => region.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
				scrolled++;
			}
		}),
		{ numRuns: 100 }
	);
	expect(scrolled).toBeGreaterThan(0);
});
