import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';

import { purchasableCreditEstimate } from '$lib/credit-pricing';
import { estimateHostedMonth, forecastCost, forecastMonths, hostedCostUsd, MAX_CALCULATOR_COMMENTS, validCountInput, validateCommentCount } from './cost';

// The published hosted plan.
const PLAN_USD = 9;
const INCLUDED = 900;

const count = fc.oneof(
	fc.integer({ min: 0, max: 5000 }),
	fc.integer({ min: 0, max: MAX_CALCULATOR_COMMENTS }),
	fc.constantFrom(0, INCLUDED - 1, INCLUDED, INCLUDED + 1, MAX_CALCULATOR_COMMENTS)
);
const badCount = fc.oneof(
	fc.integer({ min: Number.MIN_SAFE_INTEGER, max: -1 }),
	fc.integer({ min: MAX_CALCULATOR_COMMENTS + 1, max: Number.MAX_SAFE_INTEGER }),
	fc.integer({ min: 0, max: 5000 }).map((n) => n + 0.5),
	fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, MAX_CALCULATOR_COMMENTS + 1, -1)
);
const blank = fc.constantFrom(null, undefined);

describe('calculator number inputs', () => {
	test('a blank is incomplete rather than invalid, and only whole counts in range are accepted', () => {
		fc.assert(
			fc.property(count, badCount, blank, (good, bad, empty) => {
				expect(validCountInput(empty)).toBe(true);
				expect(validCountInput(good)).toBe(true);
				expect(validCountInput(bad)).toBe(false);
				expect(validateCommentCount(good)).toBe(good);
				expect(() => validateCommentCount(bad)).toThrow();
				expect(() => validateCommentCount(empty as unknown as number)).toThrow();
			})
		);
	});
});

describe('hosted cost calculator', () => {
	test('the plan includes its allowance and only the overflow is bought as bundles', () => {
		fc.assert(
			fc.property(count, count, (moderation, digest) => {
				const total = moderation + digest;
				const overflow = Math.max(0, total - INCLUDED);
				const bundles = purchasableCreditEstimate(overflow);
				const estimate = estimateHostedMonth(moderation, digest);
				expect(estimate).toEqual({
					classifications: total,
					includedUsed: total - overflow,
					purchasedUsed: overflow,
					topupCredits: bundles.credits,
					topupCostUsd: bundles.costUsd,
					remainingPurchasedCredits: bundles.credits - overflow,
					cashCostUsd: PLAN_USD + bundles.costUsd
				});
				expect(hostedCostUsd(moderation, digest)).toBe(estimate.cashCostUsd);
				// As one input, the same total is priced alike, or refused above the calculator's limit.
				if (total <= MAX_CALCULATOR_COMMENTS) expect(hostedCostUsd(total)).toBe(estimate.cashCostUsd);
				else expect(() => hostedCostUsd(total)).toThrow();
				expect(hostedCostUsd(moderation)).toBeLessThanOrEqual(estimate.cashCostUsd);
			})
		);
	});

	test('an invalid count in either input is rejected, never priced', () => {
		fc.assert(
			fc.property(badCount, count, (bad, good) => {
				expect(() => hostedCostUsd(bad, good)).toThrow();
				expect(() => hostedCostUsd(good, bad)).toThrow();
			})
		);
	});
});

describe('three-month forecast', () => {
	test('it prices the lowest, average and highest month, each as its own month', () => {
		fc.assert(
			fc.property(fc.tuple(count, count, count), (months) => {
				const sorted = [...months].sort((a, b) => a - b);
				const average = Math.round((months[0] + months[1] + months[2]) / 3);
				expect(forecastCost(months)).toEqual({
					averageComments: average,
					averageCostUsd: hostedCostUsd(average),
					lowComments: sorted[0],
					lowCostUsd: hostedCostUsd(sorted[0]),
					highComments: sorted[2],
					highCostUsd: hostedCostUsd(sorted[2])
				});
				expect(forecastMonths(months)).toEqual(forecastCost(months));
			})
		);
	});

	test('a blank or invalid month gives no forecast, and only three months are accepted', () => {
		fc.assert(
			fc.property(fc.tuple(count, count, count), fc.nat(2), fc.oneof(blank, badCount), (months, at, broken) => {
				expect(forecastMonths(months.map((month, i) => (i === at ? broken : month)))).toBeNull();
			})
		);
		fc.assert(
			fc.property(fc.array(count, { maxLength: 6 }).filter((months) => months.length !== 3), (months) => {
				expect(() => forecastCost(months)).toThrow();
			})
		);
	});
});
