import { expect, test } from 'vitest';
import { HOSTED_INCLUDED_CREDITS, validatePlanPrice } from '$lib/server/billing/plans';
import { INCLUDED_COMMENTS, MONTHLY_PLAN_USD } from './cost';

test('the displayed plan and the server grant describe the same hosted plan', () => {
	expect(INCLUDED_COMMENTS).toBe(HOSTED_INCLUDED_CREDITS);
	const hostedPrice = { id: 'price_hosted', active: true, currency: 'usd', type: 'recurring', unit_amount: MONTHLY_PLAN_USD * 100, recurring: { interval: 'month', interval_count: 1 } };
	expect(() => validatePlanPrice('hosted', hostedPrice)).not.toThrow();
});
