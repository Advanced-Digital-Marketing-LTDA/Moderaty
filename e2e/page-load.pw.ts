import type { Browser, Page, Route } from '@playwright/test';
import fc from 'fast-check';
import { test, expect } from './support/built-site';
import { widthArb } from './support/pages';

/** Runs a check on a page that was never opened before, so no file comes from a cache. */
async function onFreshPage(browser: Browser, options: Parameters<Browser['newContext']>[0], check: (page: Page) => Promise<void>) {
	const context = await browser.newContext(options);
	try {
		await check(await context.newPage());
	} finally {
		await context.close();
	}
}

const publicPaths = async (site: string) => {
	const sitemap = await (await fetch(`${site}/sitemap.xml`)).text();
	const paths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => new URL(loc ?? '').pathname);
	expect(paths.length).toBeGreaterThan(0);
	return paths;
};

/** What a reader sees of the page's own text and layout. */
const appearance = (page: Page) =>
	page.evaluate(() => {
		const { backgroundColor, color } = getComputedStyle(document.body);
		const heading = document.querySelector('h1');
		if (!heading) throw new Error('the page has no heading');
		return { backgroundColor, color, size: getComputedStyle(heading).fontSize };
	});

/** Opens a page while every other file is held back, then lets the files arrive in the given order. Returns how far the layout moved. */
async function movementWhileLoading(page: Page, url: string, order: Iterator<number>) {
	await page.addInitScript(() => {
		const total = { moved: 0 };
		Object.assign(window, { shifts: () => total.moved });
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) if ('value' in entry) total.moved += Number(entry.value);
		}).observe({ type: 'layout-shift', buffered: true });
	});
	const waiting: Route[] = [];
	let holding = true;
	await page.route('**/*', (route) => {
		if (!holding || route.request().resourceType() === 'document') return route.continue();
		waiting.push(route);
	});
	await page.goto(url, { waitUntil: 'commit' });
	await expect.poll(() => page.evaluate(() => performance.getEntriesByName('first-contentful-paint').length), { message: `${url} paints` }).toBe(1);
	const early = await appearance(page);
	expect(waiting.length, url).toBeGreaterThan(0);

	holding = false;
	while (waiting.length > 0) {
		const [next] = waiting.splice((order.next().value ?? 0) % waiting.length, 1);
		await next?.continue();
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
	}
	await page.waitForLoadState('networkidle');
	await page.evaluate(() => document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(resolve))));
	expect(await appearance(page), url).toEqual(early);
	return page.evaluate<number>('shifts()');
}

test('every public page shows in its final style before any other file arrives, and stays put as they arrive in any order', async ({ browser, site }) => {
	test.setTimeout(900_000);
	const paths = await publicPaths(site);
	const visit = fc.record({ width: widthArb(768), order: fc.infiniteStream(fc.nat()) });
	const all: number[] = [];
	let turn = 0;
	await fc.assert(
		// One page a case, taken in turn so that every page is checked.
		fc.asyncProperty(fc.tuple(visit, visit, visit), async (visits) => {
			const path = paths[turn++ % paths.length] ?? '';
			const moves: number[] = [];
			await Promise.all(visits.map(({ width, order }) =>
				onFreshPage(browser, { viewport: { width, height: 900 } }, async (page) => {
					moves.push(await movementWhileLoading(page, `${site}${path}`, order));
				})
			));
			// Two fonts can wrap a line differently at a few widths, so a page is judged by its middle result.
			// From 0.1 a visitor's layout shift no longer counts as good.
			const middle = moves.toSorted((one, other) => one - other)[1];
			expect(middle, `${path} at ${visits.map(({ width }) => width)}px moved ${moves}`).toBeLessThan(0.1);
			all.push(...moves);
		}),
		{ numRuns: 100, endOnFailure: true }
	);
	expect(turn, 'every page had its turn').toBeGreaterThanOrEqual(paths.length);
	expect(all.reduce((sum, moved) => sum + moved, 0) / all.length, 'average movement').toBeLessThan(0.01);
});

test('the homepage queue keeps the height it was served with when its animation starts, at any width', async ({ browser, site }) => {
	const heightAt = async (width: number, javaScriptEnabled: boolean) => {
		let height = 0;
		await onFreshPage(browser, { viewport: { width, height: 900 }, javaScriptEnabled }, async (page) => {
			await page.goto(`${site}/`, { waitUntil: 'networkidle' });
			height = await page.locator('.queue').evaluate((queue) => queue.getBoundingClientRect().height);
		});
		return height;
	};
	test.setTimeout(900_000);
	await fc.assert(
		fc.asyncProperty(widthArb(1024), async (width) => {
			const [running, served] = await Promise.all([heightAt(width, true), heightAt(width, false)]);
			expect(Math.abs(running - served), `${width}px`).toBeLessThan(0.5);
		}),
		{ numRuns: 100 }
	);
});
