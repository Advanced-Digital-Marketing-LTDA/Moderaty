import fc from 'fast-check';
import { test, expect } from './support/fixture';
import { boxOf, openPage } from './support/pages';

test('the last call to action stays centered under its headline at any desktop width', async ({ app, page }) => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1024, max: 1920 }), async (width) => {
			await openPage(page, `${app.baseURL}/`, width);
			const section = page.locator('section.final-cta');
			await section.scrollIntoViewIfNeeded();
			const center = async (selector: string) => {
				const box = await boxOf(section.locator(selector).first());
				return box.x + box.width / 2;
			};
			const headline = await center('h2');
			for (const selector of ['.intro', '.cta', '.secondary', '.microcopy']) expect(Math.abs((await center(selector)) - headline), selector).toBeLessThanOrEqual(1);
		}),
		{ numRuns: 5 }
	);
});
