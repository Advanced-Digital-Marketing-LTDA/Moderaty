import fc from 'fast-check';
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixture';
import { expectNoSidewaysScroll, openPage } from './support/pages';

const TYPES = { 'Long-form': ['Long-form'], Shorts: ['Shorts'], 'Both (mixed)': ['Long-form', 'Shorts'] } as const;
type Stream = 'Long-form' | 'Shorts';
const views = (page: Page, stream: Stream) => page.getByRole('textbox', { name: `${stream} monthly views`, exact: true });
const rpm = (page: Page, stream: Stream) => page.getByRole('textbox', { name: `${stream} RPM (USD per 1,000 views)`, exact: true });
const choose = (page: Page, type: string) => page.getByRole('radio', { name: type, exact: true }).check();
const submit = (page: Page) => page.getByRole('button', { name: 'Calculate earnings' }).click();
const figure = (page: Page, name: string) => page.locator('.figures > div').filter({ has: page.locator(`dt:text-is("${name}")`) }).locator('dd');
const amount = (text: string) => Number(text.replace(/[$,]/g, ''));

/** Whole thousands of views and an RPM in cents, so the answer is a whole number of cents. */
const streamArb = fc.record({ thousands: fc.integer({ min: 1, max: 90_000 }), cents: fc.integer({ min: 1, max: 9_999 }) });
const formArb = fc.record({ type: fc.constantFrom(...(Object.keys(TYPES) as (keyof typeof TYPES)[])), 'Long-form': streamArb, Shorts: streamArb });

test.beforeEach(({ app, page }) => {
	test.setTimeout(600_000);
	return openPage(page, `${app.baseURL}/tools/youtube-money-calculator/`, 1280);
});

async function fill(page: Page, form: { type: keyof typeof TYPES } & Record<Stream, { thousands: number; cents: number }>) {
	await choose(page, form.type);
	for (const stream of TYPES[form.type]) {
		await views(page, stream).fill(String(form[stream].thousands * 1000));
		await rpm(page, stream).fill((form[stream].cents / 100).toFixed(2));
	}
}

test('the earnings shown are the views times the RPM of the chosen types, and any edit clears them', async ({ page }) => {
	await fc.assert(
		fc.asyncProperty(formArb, fc.nat(), async (form, pick) => {
			await fill(page, form);
			await submit(page);
			await expect(page.locator('.results')).toBeFocused();
			const cents = TYPES[form.type].reduce((sum, stream) => sum + form[stream].thousands * form[stream].cents, 0);
			expect(amount(await figure(page, 'Monthly').innerText())).toBe(cents / 100);
			expect(amount(await figure(page, 'Yearly').innerText())).toBe((cents * 12) / 100);

			const shown = TYPES[form.type];
			const edited = shown[pick % shown.length] ?? 'Shorts';
			await rpm(page, edited).fill(((form[edited].cents + 1) / 100).toFixed(2));
			await expect(page.locator('.figures')).toHaveCount(0);
		}),
		{ numRuns: 100 }
	);
});

test('a missing or wrong number gives a message about that field instead of earnings', async ({ page }) => {
	await fc.assert(
		fc.asyncProperty(formArb, fc.nat(), fc.constantFrom(views, rpm), fc.constantFrom('', '  ', 'abc', '-3', '1,000', '0', '1e3'), async (form, pick, field, wrong) => {
			await fill(page, form);
			const shown = TYPES[form.type];
			const stream = shown[pick % shown.length] ?? 'Shorts';
			await field(page, stream).fill(wrong);
			await submit(page);
			await expect(page.getByRole('alert')).toContainText(`${stream} ${field === rpm ? 'RPM' : 'monthly views'}`);
			await expect(page.locator('.results')).toBeFocused();
			await expect(page.locator('.figures')).toHaveCount(0);
		}),
		{ numRuns: 100 }
	);
});

test('only the fields of the chosen type are shown, and what was typed survives a change of type', async ({ page }) => {
	await fc.assert(
		fc.asyncProperty(formArb, fc.array(fc.constantFrom(...(Object.keys(TYPES) as (keyof typeof TYPES)[])), { minLength: 1, maxLength: 4 }), async (form, types) => {
			await fill(page, { ...form, type: 'Both (mixed)' });
			for (const type of types) {
				await choose(page, type);
				for (const stream of TYPES['Both (mixed)']) {
					const shown = (TYPES[type] as readonly Stream[]).includes(stream);
					for (const field of [views, rpm]) await expect(field(page, stream)).toBeVisible({ visible: shown });
				}
			}
			await choose(page, 'Both (mixed)');
			for (const stream of TYPES['Both (mixed)']) await expect(views(page, stream)).toHaveValue(String(form[stream].thousands * 1000));
		}),
		{ numRuns: 100 }
	);
});

/**
 * The result follows the reader down the form, so compare them from the top. The page can start scrolling again
 * after a resize, so go to the top and read both boxes in one step, with no time for it to move in between.
 */
const boxesFromTop = (page: Page) => page.evaluate(() => {
	const box = (selector: string) => {
		const found = document.querySelector(selector);
		if (!found) throw new Error(`${selector} is not on the page`);
		const { x, y, width, height } = found.getBoundingClientRect();
		return { x, y, width, height };
	};
	window.scrollTo({ top: 0, behavior: 'instant' });
	return { entry: box('form.calculator'), results: box('.results') };
});

test('the result sits beside the form on a wide screen and under it on a narrow one, and always fits', async ({ page }) => {
	await fc.assert(
		fc.asyncProperty(formArb, fc.boolean(), fc.integer({ min: 760, max: 1920 }), fc.integer({ min: 320, max: 759 }), async (form, calculated, wide, narrow) => {
			await fill(page, form);
			if (calculated) await submit(page);
			for (const width of [wide, narrow]) {
				await page.setViewportSize({ width, height: 900 });
				await expectNoSidewaysScroll(page, String(width));
				await expect(page.locator('form.calculator')).toBeVisible();
				await expect(page.locator('.results')).toBeVisible();
				const { entry, results } = await boxesFromTop(page);
				if (width === wide) {
					expect(results.x).toBeGreaterThanOrEqual(entry.x + entry.width - 1);
					expect(Math.abs(results.y - entry.y)).toBeLessThan(8);
				} else expect(results.y).toBeGreaterThanOrEqual(entry.y + entry.height - 1);
			}
		}),
		{ numRuns: 100 }
	);
});
