import { expect, test } from 'vitest';
import { YOUTUBE_MONEY_CALCULATOR } from './youtube-money-content';

test('the calculator path is a site-relative path with a trailing slash', () => {
	expect(YOUTUBE_MONEY_CALCULATOR.path).toBe('/tools/youtube-money-calculator/');
});
