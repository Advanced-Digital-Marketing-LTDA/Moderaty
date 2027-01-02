import fc from 'fast-check';
import { test } from './support/fixture';
import { expectSafeOutsideLinks, expectWorkingContents, openPage, resizePage, widthArb } from './support/pages';

test('the CommentShark comparison opens its sources safely and can be read at any width', async ({ app, page }) => {
	test.setTimeout(600_000);
	await openPage(page, `${app.baseURL}/moderaty-vs-commentshark/`, 1440);
	await fc.assert(
		fc.asyncProperty(widthArb(1440), fc.array(fc.nat(), { minLength: 1, maxLength: 2 }), async (width, picks) => {
			await resizePage(page, width);
			await expectSafeOutsideLinks(page.locator('article.blog-article #sources ~ ul').first().getByRole('link'));
			await expectWorkingContents(page, picks);
		}),
		{ numRuns: 100 }
	);
});
