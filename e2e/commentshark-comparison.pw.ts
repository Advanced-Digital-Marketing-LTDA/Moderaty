import fc from 'fast-check';
import { test } from './support/fixture';
import { expectSafeOutsideLinks, expectWorkingContents, openPage, widthArb } from './support/pages';

test('the CommentShark comparison opens its sources safely and can be read at any width', async ({ app, page }) => {
	await fc.assert(
		fc.asyncProperty(widthArb(1440), fc.array(fc.nat(), { minLength: 1, maxLength: 2 }), async (width, picks) => {
			await openPage(page, `${app.baseURL}/moderaty-vs-commentshark/`, width);
			await expectSafeOutsideLinks(page.locator('article.blog-article #sources ~ ul').first().getByRole('link'));
			await expectWorkingContents(page, picks);
		}),
		{ numRuns: 4 }
	);
});
