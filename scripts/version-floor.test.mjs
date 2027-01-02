import fc from 'fast-check';
import { expect, test } from 'vitest';
import { atLeast } from './version-floor.mjs';

const segmentArb = fc.oneof(fc.nat(12), fc.nat(100_000));
const versionArb = fc.tuple(segmentArb, segmentArb, segmentArb);

test('the first segment that differs decides, read as a number, and every version meets itself', () => {
	fc.assert(
		fc.property(versionArb, versionArb, fc.integer({ min: 0, max: 2 }), fc.integer({ min: 1, max: 100_000 }), (floor, rest, at, raise) => {
			// Same segments before `at`, a higher one at it, anything after it.
			const higher = floor.map((part, index) => (index < at ? part : index === at ? part + raise : rest[index]));
			const [low, high] = [floor.join('.'), higher.join('.')];
			expect(atLeast(high, low)).toBe(true);
			expect(atLeast(low, high)).toBe(false);
			expect(atLeast(low, low)).toBe(true);
		})
	);
});

test('anything but an exact major.minor.patch is refused, whichever side it is on', () => {
	const malformedArb = fc.oneof(
		versionArb.map((parts) => `${parts.join('.')}-beta`),
		versionArb.map((parts) => `v${parts.join('.')}`),
		versionArb.map((parts) => parts.slice(0, 2).join('.')),
		versionArb.map((parts) => `^${parts.join('.')}`),
		fc.constant(undefined),
		fc.stringMatching(/^[a-z]{0,8}$/)
	);
	fc.assert(
		fc.property(malformedArb, versionArb, (malformed, parts) => {
			const exact = parts.join('.');
			expect(() => atLeast(malformed, exact)).toThrow(/exact major\.minor\.patch/);
			expect(() => atLeast(exact, malformed)).toThrow(/exact major\.minor\.patch/);
		})
	);
});
