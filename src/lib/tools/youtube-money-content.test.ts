import { expect, test } from 'vitest';
import { NICHE_CPM_ROWS, YOUTUBE_MONEY_CALCULATOR, YOUTUBE_MONEY_SOURCES } from './youtube-money-content';

test('every niche CPM row is a real range with a unique name', () => {
	for (const row of NICHE_CPM_ROWS) expect(row.cpmLow).toBeLessThan(row.cpmHigh);
	expect(new Set(NICHE_CPM_ROWS.map((row) => row.niche)).size).toBe(NICHE_CPM_ROWS.length);
});

test('the calculator path is a site-relative path with a trailing slash', () => {
	expect(YOUTUBE_MONEY_CALCULATOR.path).toBe('/tools/youtube-money-calculator/');
});

test('every cited source is an https link', () => {
	for (const source of Object.values(YOUTUBE_MONEY_SOURCES)) {
		expect(new URL(source.href).protocol).toBe('https:');
	}
});
