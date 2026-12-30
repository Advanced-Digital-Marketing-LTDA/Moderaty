import * as fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { relativeTime } from './relative-time';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Each unit starts where the one before it ends. */
const UNITS = [
	['minute', MINUTE],
	['hour', 60 * MINUTE],
	['day', DAY],
	['week', 7 * DAY],
	['month', 30 * DAY],
	['year', 365 * DAY]
] as const;

const now = fc.date({ min: new Date('1990-01-01'), max: new Date('2100-01-01'), noInvalidDate: true });
// Ages from the future to decades old; each run also tries both sides of every unit boundary.
const age = fc.integer({ min: -DAY, max: 40 * 365 * DAY });
const EDGES = UNITS.flatMap(([, size]) => [size - 1, size, 2 * size]);

test('an age reads as whole units of the largest unit it has reached', () => {
	fc.assert(
		fc.property(now, age, (at, random) => {
			for (const elapsed of [random, ...EDGES]) expectAge(at, elapsed);
		})
	);
});

function expectAge(at: Date, elapsed: number) {
	const reached = UNITS.filter(([, size]) => elapsed >= size).at(-1);
	const count = reached ? Math.floor(elapsed / reached[1]) : 0;
	const expected = reached ? `${count} ${reached[0]}${count === 1 ? '' : 's'} ago` : 'just now';
	const iso = new Date(at.getTime() - elapsed).toISOString();
	expect(relativeTime(iso, at)).toBe(expected);
	// Without a reference time, the age is measured from the present.
	vi.useFakeTimers({ now: at });
	try {
		expect(relativeTime(iso)).toBe(expected);
	} finally {
		vi.useRealTimers();
	}
}

test('text that is not a date comes back unchanged', () => {
	fc.assert(
		fc.property(fc.string().filter((text) => Number.isNaN(new Date(text).getTime())), now, (text, at) => {
			expect(relativeTime(text, at)).toBe(text);
		})
	);
});
