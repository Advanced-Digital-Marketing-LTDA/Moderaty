import fc from 'fast-check';
import { test, expect } from './support/fixture';
import { boxOf, openPage, resizePage } from './support/pages';

test('the last call to action stays centered under its headline at any desktop width', async ({ app, page }) => {
	test.setTimeout(600_000);
	await openPage(page, `${app.baseURL}/`, 1920);
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1024, max: 1920 }), async (width) => {
			await resizePage(page, width);
			const section = page.locator('section.final-cta');
			await section.scrollIntoViewIfNeeded();
			const center = async (selector: string) => {
				const box = await boxOf(section.locator(selector).first());
				return box.x + box.width / 2;
			};
			const headline = await center('h2');
			for (const selector of ['.intro', '.cta', '.secondary', '.microcopy']) expect(Math.abs((await center(selector)) - headline), selector).toBeLessThanOrEqual(1);
		}),
		{ numRuns: 100 }
	);
});
