import { expect, test } from 'vitest';
import { HOSTED_INCLUDED_CREDITS, PLAN_PRICES } from '$lib/server/billing/plans';
import { INCLUDED_COMMENTS, MONTHLY_PLAN_USD } from './cost';

test('the displayed plan and the server grant describe the same hosted plan', () => {
	expect(INCLUDED_COMMENTS).toBe(HOSTED_INCLUDED_CREDITS);
	expect(PLAN_PRICES.hosted.cents).toBe(MONTHLY_PLAN_USD * 100);
});
