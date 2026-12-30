import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { relativeTime as siteRelativeTime } from '$lib/relative-time';
import { avatarInitial, formatCount, isTruncated, minutesLabel, relativeTime, revealDelaySeconds } from './commentSearchFormat';
import { formatCount as calculatorFormatCount } from './youtube-money-format';

const now = fc.integer({ min: Date.parse('2001-01-01T00:00:00Z'), max: Date.parse('2099-01-01T00:00:00Z') });
const DAY = 86_400;
// Ages in seconds from the future to decades old; each run also tries both sides of every unit boundary.
const age = fc.integer({ min: -DAY, max: 40 * 365 * DAY });
const EDGES = [60, 3600, DAY, 7 * DAY, 30 * DAY, 365 * DAY].flatMap((size) => [size - 1, size, 2 * size]);

test("a comment's age reads the same way the rest of the site reads an age", () => {
	fc.assert(
		fc.property(now, age, (nowMs, random) => {
			for (const seconds of [random, ...EDGES]) {
				const iso = new Date(nowMs - seconds * 1000).toISOString();
				expect(relativeTime(iso, nowMs)).toBe(siteRelativeTime(iso, new Date(nowMs)));
			}
		})
	);
});

test('a count is written the same way everywhere on the tools', () => {
	fc.assert(
		fc.property(fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }), (n) => {
			expect(formatCount(n)).toBe(calculatorFormatCount(n));
		})
	);
});

test('the avatar shows the first letter or digit of a name as one capital, or a question mark', () => {
	const symbols = fc.string({ unit: fc.constantFrom('@', '_', '!', '.', '-', ' ', '💀'), maxLength: 4 });
	// ß and ŉ have no single capital letter.
	const letter = fc.constantFrom('a', 'q', 'Z', 'ñ', 'é', 'ж', '中', '4', 'ß', 'ŉ');
	fc.assert(
		fc.property(symbols, letter, fc.string(), symbols, (before, first, rest, only) => {
			const capital = first.toUpperCase();
			expect(avatarInitial(before + first + rest)).toBe([...capital].length === 1 ? capital : first);
			expect(avatarInitial(only)).toBe('?');
		})
	);
});

test('cards fade in one step apart and stop stepping at the tenth, so none appears out of order', () => {
	fc.assert(
		fc.property(fc.integer({ min: 0, max: 200 }), (index) => {
			expect(revealDelaySeconds(index)).toBeCloseTo(Math.min(index, 9) * 0.05, 10);
		})
	);
});

test('a wait is the fewest whole minutes that cover it, never zero', () => {
	fc.assert(
		fc.property(fc.oneof(fc.integer({ min: 0, max: 100_000 }), fc.constantFrom(0, 1, 59, 60, 61, 120, 121)), (seconds) => {
			const [, count, unit] = /^(\d+) (minutes?)$/.exec(minutesLabel(seconds))!;
			const minutes = Number(count);
			expect(minutes).toBeGreaterThanOrEqual(1);
			expect(minutes * 60).toBeGreaterThanOrEqual(seconds);
			if (minutes > 1) expect((minutes - 1) * 60).toBeLessThan(seconds);
			expect(unit).toBe(minutes === 1 ? 'minute' : 'minutes');
		})
	);
});

test('a clamped text counts as cut off only when it overflows its box by more than a rounding pixel', () => {
	const height = fc.integer({ min: 0, max: 2000 });
	fc.assert(
		fc.property(height, fc.oneof(fc.integer({ min: -50, max: 500 }), fc.constantFrom(0, 1, 2)), (clientHeight, overflow) => {
			expect(isTruncated({ clientHeight, scrollHeight: clientHeight + overflow })).toBe(overflow >= 2);
		})
	);
});
