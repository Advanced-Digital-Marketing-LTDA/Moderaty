import fc from 'fast-check';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './support/fixture';
import { boxOf, goBackTo, openPage, resizePage, widthArb } from './support/pages';

/** From this width on the bar shows every link; below it a button opens them. */
const WIDE = 1152;
const GAP = 24;
const desktopArb = fc.integer({ min: WIDE, max: 1920 });

/** The navigation in use at the current width, opened when it is folded away. */
async function openNavigation(page: Page) {
	const menu = page.locator('header.nav .menu-btn');
	const folded = await menu.isVisible();
	if (folded && (await menu.getAttribute('aria-expanded')) !== 'true') await menu.click();
	const navigation = page.locator(folded ? '.mobile-links' : '.links');
	await expect(navigation).toBeVisible();
	return { folded, navigation, toggle: navigation.locator('button[aria-controls]') };
}

const panelOf = async (page: Page, toggle: Locator) => page.locator(`#${await toggle.getAttribute('aria-controls')}`);

test('every tool can be reached from the menu at any width', async ({ app, page, request }) => {
	test.setTimeout(600_000);
	const home = `${app.baseURL}/`;
	await openPage(page, home, WIDE);
	await fc.assert(
		fc.asyncProperty(widthArb(WIDE), fc.nat(), async (width, pick) => {
			await goBackTo(page, home, page.locator('section.final-cta'));
			await resizePage(page, width);
			const { folded, toggle } = await openNavigation(page);
			expect(folded).toBe(width < WIDE);
			const panel = await panelOf(page, toggle);
			await expect(toggle).toHaveAttribute('aria-expanded', 'false');
			await expect(panel).toHaveCount(0);
			await toggle.click();
			await expect(toggle).toHaveAttribute('aria-expanded', 'true');
			const links = panel.getByRole('link');
			const hrefs = await links.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href') ?? ''));
			expect(hrefs.length).toBeGreaterThan(0);
			for (const href of hrefs) expect((await request.get(`${app.baseURL}${href}`)).status(), href).toBe(200);
			const at = pick % hrefs.length;
			const href = hrefs[at] ?? '';
			await links.nth(at).click();
			await expect(page).toHaveURL(`${app.baseURL}${href}`);
			await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
			await expect(panel).toHaveCount(0);
		}),
		{ numRuns: 100 }
	);
});

test('the open tools menu closes on Escape, on its button and on a click elsewhere, and never otherwise', async ({ app, page }) => {
	test.setTimeout(600_000);
	await openPage(page, `${app.baseURL}/`, WIDE);
	const { toggle } = await openNavigation(page);
	const panel = await panelOf(page, toggle);
	const acts = {
		escape: () => page.keyboard.press('Escape'),
		button: () => toggle.click(),
		outside: () => page.mouse.click(5, 800),
		otherKey: () => page.keyboard.press('Shift'),
		inside: () => panel.click({ position: { x: 2, y: 2 } })
	};
	let open = false;
	await fc.assert(
		fc.asyncProperty(fc.array(fc.constantFrom(...(Object.keys(acts) as (keyof typeof acts)[])), { minLength: 3, maxLength: 10 }), async (steps) => {
			for (const step of steps) {
				if (step === 'inside' && !open) continue;
				await acts[step]();
				open = step === 'button' ? !open : open && (step === 'inside' || step === 'otherKey');
				await expect(toggle).toHaveAttribute('aria-expanded', String(open));
				await expect(panel).toHaveCount(open ? 1 : 0);
			}
		}),
		{ numRuns: 100 }
	);
});

test('the full bar fits on one row with room between its groups from the width where it appears', async ({ app, page }) => {
	test.setTimeout(600_000);
	await openPage(page, `${app.baseURL}/`, WIDE);
	await fc.assert(
		fc.asyncProperty(fc.oneof(desktopArb, fc.constant(WIDE)), async (width) => {
			await page.setViewportSize({ width, height: 900 });
			const bar = page.locator('.nav-inner');
			const [wordmark, links, cta, inner] = await Promise.all([boxOf(bar.locator('.wordmark')), boxOf(bar.locator('.links')), boxOf(bar.locator('.cta')), boxOf(bar)]);
			expect(links.x - (wordmark.x + wordmark.width)).toBeGreaterThanOrEqual(GAP - 0.5);
			expect(cta.x - (links.x + links.width)).toBeGreaterThanOrEqual(GAP - 0.5);
			expect(cta.x + cta.width).toBeLessThanOrEqual(inner.x + inner.width - GAP + 0.5);
			// A wrapped item would sit on a row of its own.
			const middles = await bar.locator('.links > *').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect()).map((box) => box.top + box.height / 2));
			expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(4);
		}),
		{ numRuns: 100 }
	);
});

test('the tools button looks like the links beside it at any width', async ({ app, page }) => {
	test.setTimeout(600_000);
	await openPage(page, `${app.baseURL}/`, WIDE);
	await fc.assert(
		fc.asyncProperty(widthArb(WIDE), async (width) => {
			await resizePage(page, width);
			const { navigation, toggle } = await openNavigation(page);
			const look = (locator: Locator) =>
				locator.evaluate((element) => {
					const style = getComputedStyle(element);
					return [style.fontFamily, style.fontSize, style.fontWeight, style.letterSpacing, style.textTransform, style.color];
				});
			// The pointer is left where it last clicked; a link under it would show its hover color.
			await page.mouse.move(0, 899);
			expect(await look(toggle)).toEqual(await look(navigation.locator('> a').first()));
		}),
		{ numRuns: 100 }
	);
});
