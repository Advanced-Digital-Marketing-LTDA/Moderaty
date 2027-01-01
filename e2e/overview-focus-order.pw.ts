import fc from 'fast-check';
import { test, expect } from './support/fixture';
import { boxOf, openPage } from './support/pages';

const pause = 'Pause moderation on Synthetic Channel';
const sensitivity = 'Set sensitivity to Edge Lord';
const replies = 'Save reply moderation setting for Synthetic Channel';
const history = 'How far back to analyze comments on Synthetic Channel';
/** Above this width the settings fill the left column; pause and history sit in the right one. */
const ONE_COLUMN = 1020;

test('Tab follows the layout of the channel overview at any width, and pausing can be undone', async ({ app, page, context }) => {
	await context.addCookies([{ name: 'moderaty_session', value: app.token, url: app.baseURL, httpOnly: true, sameSite: 'Lax' }]);
	await fc.assert(
		fc.asyncProperty(fc.boolean().chain((wide) => fc.record({ wide: fc.constant(wide), width: wide ? fc.integer({ min: ONE_COLUMN + 1, max: 1920 }) : fc.integer({ min: 360, max: ONE_COLUMN }) })), async ({ wide, width }) => {
			await openPage(page, `${app.baseURL}/channels/${app.channelId}`, width);
			const pauseBox = await boxOf(page.getByRole('button', { name: pause }));
			const repliesBox = await boxOf(page.getByRole('button', { name: replies }));
			expect(pauseBox.x > repliesBox.x + repliesBox.width).toBe(wide);
			expect(pauseBox.y).toBeLessThan(repliesBox.y);

			const order = wide ? [sensitivity, replies, pause, history] : [pause, sensitivity, replies, history];
			const stops: string[] = [];
			for (let press = 0; press < 80 && stops.at(-1) !== history; press++) {
				await page.keyboard.press('Tab');
				stops.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? ''));
			}
			expect(stops.filter((stop) => order.includes(stop))).toEqual(order);

			await page.getByRole('button', { name: pause }).click();
			const resume = page.getByRole('button', { name: 'Resume moderation on Synthetic Channel' });
			await expect(resume).toBeVisible();
			await page.reload();
			await page.waitForLoadState('networkidle');
			await expect(page.getByRole('button', { name: pause })).toHaveCount(0);
			await resume.click();
			await expect(page.getByRole('button', { name: pause })).toBeVisible();
		}),
		{ numRuns: 4, examples: [[{ wide: true, width: 1280 }], [{ wide: false, width: 390 }]] }
	);
});
