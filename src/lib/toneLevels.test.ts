import fc from 'fast-check';
import { expect, test } from 'vitest';
import './server/testarbitraries';
import { TONE_LEVELS, isToneLevel } from './toneLevels';

test('a value is a level exactly when it is one of the listed levels, never something that only looks like one', () => {
	fc.assert(
		fc.property(fc.constantFrom(...TONE_LEVELS), fc.anything(), fc.integer({ min: -5, max: 10 }), (level, anything, number) => {
			expect(isToneLevel(level)).toBe(true);
			for (const lookalike of [String(level), [level], { level }, level + 0.5]) expect(isToneLevel(lookalike)).toBe(false);
			for (const value of [anything, number]) expect(isToneLevel(value)).toBe(TONE_LEVELS.some((known) => known === value));
		})
	);
});
