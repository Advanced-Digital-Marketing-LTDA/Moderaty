import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { HOSTED_INCLUDED_CREDITS, PLAN_PRICES } from '$lib/server/billing/plans';
import { INCLUDED_COMMENTS, MAX_CALCULATOR_COMMENTS, estimateHostedMonth } from './cost';

test('the displayed plan and the server grant describe the same hosted plan', () => {
	const count = fc.oneof(fc.integer({ min: 0, max: MAX_CALCULATOR_COMMENTS }), fc.integer({ min: 0, max: HOSTED_INCLUDED_CREDITS * 2 }), fc.constantFrom(HOSTED_INCLUDED_CREDITS, HOSTED_INCLUDED_CREDITS + 1));
	fc.assert(
		fc.property(count, (comments) => {
			const month = estimateHostedMonth(comments);
			expect(INCLUDED_COMMENTS).toBe(HOSTED_INCLUDED_CREDITS);
			expect(month.includedUsed).toBe(Math.min(comments, HOSTED_INCLUDED_CREDITS));
			// A month inside the grant costs exactly what the server charges for the plan.
			expect(Math.round((month.cashCostUsd - month.topupCostUsd) * 100)).toBe(PLAN_PRICES.hosted.cents);
			expect(month.topupCostUsd === 0).toBe(comments <= HOSTED_INCLUDED_CREDITS);
		})
	);
});
