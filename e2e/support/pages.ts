import { expect, type Locator, type Page } from '@playwright/test';
import fc from 'fast-check';

/** Screens from a small phone to a wide desktop: both sides of a layout change are drawn often, and so is its edge. */
export const widthArb = (breakpoint: number) => fc.oneof(fc.integer({ min: 320, max: breakpoint - 1 }), fc.integer({ min: breakpoint, max: 1920 }), fc.constantFrom(breakpoint - 1, breakpoint));

/** Opens a page at a width, waits until its handlers are attached, and checks that it never scrolls sideways. */
export async function openPage(page: Page, url: string, width: number) {
	await page.setViewportSize({ width, height: 900 });
	const response = await page.goto(url);
	expect(response?.status(), url).toBe(200);
	await page.waitForLoadState('networkidle');
	await expectNoSidewaysScroll(page, url);
}

/** Gives a loaded page another width, which costs far less than loading it again. */
export async function resizePage(page: Page, width: number) {
	await page.setViewportSize({ width, height: 900 });
	await expectNoSidewaysScroll(page, `${page.url()} at ${width}px`);
}

/** Walks the browser history back to a page already visited, without loading it again. `content` is something that page shows. */
export async function goBackTo(page: Page, url: string, content: Locator) {
	const { pathname } = new URL(url);
	for (let step = 0; page.url() !== url && step < 20; step++) {
		await page.goBack();
		// The page renders after its address changes; a further step before then would race it.
		if (new URL(page.url()).pathname === pathname) await expect(content).toBeAttached();
	}
	await expect(page).toHaveURL(url);
	await expect(content).toBeAttached();
}

export async function expectNoSidewaysScroll(page: Page, where: string) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), where).toBeLessThanOrEqual(0);
}

export async function boxOf(locator: Locator) {
	const box = await locator.boundingBox();
	if (!box) throw new Error(`${locator} has no layout box`);
	return box;
}

/** The list of contents of an article: shown once at any width, and each of its links leads to its section. */
export async function expectWorkingContents(page: Page, picks: number[]) {
	const article = page.locator('article.blog-article');
	const wide = article.locator('.desktop-contents');
	const narrow = article.locator('.mobile-contents');
	const folded = await narrow.isVisible();
	await expect(wide).toBeVisible({ visible: !folded });
	const links = (folded ? narrow : wide).locator('a[href^="#"]');
	const targets = await article.locator('.mobile-contents a[href^="#"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href') ?? ''));
	expect(targets.length).toBeGreaterThan(1);
	for (const target of targets) await expect(article.locator(target), target).toHaveCount(1);
	for (const target of picks.map((pick) => targets[pick % targets.length] ?? '')) {
		// From the top, so a section left on screen by an earlier click cannot stand in for this one.
		await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
		if (folded) await narrow.locator('summary').click();
		await links.and(page.locator(`[href="${target}"]`)).click();
		await expect(article.locator(target)).toBeInViewport();
		if (folded) await expect(narrow).not.toHaveAttribute('open', '');
	}
}

/** Links that leave the site open beside it and get no handle on the page they came from. */
export async function expectSafeOutsideLinks(links: Locator) {
	const found = await links.evaluateAll((nodes) => nodes.map((node) => ({ target: node.getAttribute('target'), rel: node.getAttribute('rel') ?? '' })));
	expect(found.length).toBeGreaterThan(0);
	for (const { target, rel } of found) {
		expect(target).toBe('_blank');
		expect(rel.split(' ')).toContain('noopener');
	}
}
