import fc from 'fast-check';
import { MODERATION_GUIDE } from '../src/lib/blogs/moderation-guide';
import { test, expect } from './support/fixture';
import { expectWorkingContents, openPage, widthArb } from './support/pages';

test('the moderation guide can be read at any width, and its links into the homepage land on their section', async ({ app, page }) => {
	const guide = `${app.baseURL}${MODERATION_GUIDE.path}`;
	await fc.assert(
		fc.asyncProperty(widthArb(1440), fc.array(fc.nat(), { minLength: 1, maxLength: 2 }), fc.nat(), async (width, picks, pick) => {
			await openPage(page, guide, width);
			await expectWorkingContents(page, picks);
			const links = page.locator('article.blog-article a[href^="/#"]');
			const count = await links.count();
			expect(count).toBeGreaterThan(0);
			// Follow the link the way a reader does: click it on the guide page.
			const link = links.nth(pick % count);
			const target = new URL((await link.getAttribute('href')) ?? '', app.baseURL);
			await link.click();
			await expect(page).toHaveURL(target.href);
			await expect(page.locator(target.hash)).toBeInViewport();
		}),
		{ numRuns: 4 }
	);
});
