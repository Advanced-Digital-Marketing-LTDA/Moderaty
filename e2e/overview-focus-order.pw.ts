import { test, expect } from './support/fixture';

const pause = /^Pause moderation on /;
const sensitivity = /^Set sensitivity to Edge Lord$/;
const replies = /^Save reply moderation setting for /;
const history = /^How far back to analyze comments on /;

for (const { name, width, height, order } of [
	// Settings fill the left column; pause and history sit in the right one.
	{ name: 'desktop', width: 1280, height: 900, order: [sensitivity, replies, pause, history] },
	{ name: 'phone', width: 390, height: 844, order: [pause, sensitivity, replies, history] }
]) {
	test(`Tab follows the layout of the channel overview and pause works on ${name}`, async ({ app, page, context }) => {
		await context.addCookies([{ name: 'moderaty_session', value: app.token, url: app.baseURL, httpOnly: true, sameSite: 'Lax' }]);
		await page.setViewportSize({ width, height });
		await page.goto(`${app.baseURL}/channels/${app.channelId}`);
		await page.waitForLoadState('networkidle');
		const pauseBox = await page.getByRole('button', { name: pause }).boundingBox();
		const repliesBox = await page.getByRole('button', { name: replies }).boundingBox();
		if (!pauseBox || !repliesBox) throw new Error('overview controls have no layout box');
		expect(pauseBox.x > repliesBox.x + repliesBox.width).toBe(name === 'desktop');
		expect(pauseBox.y).toBeLessThan(repliesBox.y);

		const stops: string[] = [];
		for (let press = 0; press < 80 && !history.test(stops.at(-1) ?? ''); press++) {
			await page.keyboard.press('Tab');
			stops.push(await page.evaluate(() => {
				const element = document.activeElement;
				return element?.getAttribute('aria-label') ?? element?.textContent?.trim() ?? '';
			}));
		}
		const reached = stops.filter((stop) => order.some((control) => control.test(stop)));
		expect(reached).toEqual(order.map((control) => expect.stringMatching(control)));

		await page.getByRole('button', { name: pause }).click();
		await expect(page.getByText(/^Moderation is paused for /)).toBeVisible();
		await page.getByRole('button', { name: /^Resume moderation on / }).click();
		await expect(page.getByRole('button', { name: pause })).toBeVisible();
	});
}
