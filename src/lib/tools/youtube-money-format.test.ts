import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { MAX_RPM_USD, RPM_DECIMALS } from './youtube-money';
import { formatCount, formatRpm, formatUsd } from './youtube-money-format';

/** Digits grouped in threes, optionally with decimals. */
const GROUPED = /^\$?\d{1,3}(,\d{3})*(\.\d+)?$/;
const read = (shown: string) => Number(shown.replace(/[$,]/g, ''));
const SCALE = 10 ** RPM_DECIMALS;

test('an RPM is shown with every decimal the visitor could type, so the sum on screen reproduces', () => {
	fc.assert(
		fc.property(fc.integer({ min: 1, max: MAX_RPM_USD * SCALE }), fc.integer({ min: 0, max: RPM_DECIMALS }), (n, dropped) => {
			const step = 10 ** dropped;
			const rpm = (Math.ceil(n / step) * step) / SCALE;
			const shown = formatRpm(rpm);
			expect(shown).toMatch(GROUPED);
			expect(shown).toMatch(/^\$[\d,]+\.\d{2,}$/);
			expect(read(shown)).toBe(rpm);
		}),
		{ numRuns: 500 }
	);
});

test('an amount is shown to the nearest cent, and earnings above zero never read as zero', () => {
	const amount = fc.oneof(fc.double({ min: 0, max: 1e9, noNaN: true }), fc.double({ min: 0, max: 0.01, noNaN: true }), fc.constantFrom(0, 0.0049999, 0.005));
	fc.assert(
		fc.property(amount, (value) => {
			const shown = formatUsd(value);
			if (value > 0 && value < 0.005) {
				expect(shown).not.toBe('$0.00');
				expect(shown).toContain('$0.01');
			} else {
				expect(shown).toMatch(/^\$\d{1,3}(,\d{3})*\.\d{2}$/);
				expect(Math.abs(read(shown) - value)).toBeLessThanOrEqual(0.005 + 1e-6);
			}
		}),
		{ numRuns: 500 }
	);
});

test('a count keeps its value, grouped in threes', () => {
	fc.assert(
		fc.property(fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }), (n) => {
			// A count is whole and is not money.
			expect(formatCount(n)).toMatch(/^\d{1,3}(,\d{3})*$/);
			expect(read(formatCount(n))).toBe(n);
		})
	);
});
