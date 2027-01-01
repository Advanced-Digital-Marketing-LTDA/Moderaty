import * as fc from 'fast-check';
import { expect, test } from 'vitest';

import { USD_PER_CREDIT, bundleDiscountPercent, expectedBundlePriceCents, progressiveCreditCostUsd, purchasableCreditCostUsd, purchasableCreditEstimate } from './credit-pricing';
import { CREDIT_BUNDLES } from './server/stripe/bundles';

/** The published volume schedule: the rate of the n-th credit bought. */
const rateOf = (nth: number) => 0.05 * (1 - (nth <= 100 ? 0 : nth <= 500 ? 23 : 41) / 100);
const credits = fc.oneof(fc.integer({ min: 0, max: 6000 }), fc.constantFrom(1, 99, 100, 101, 499, 500, 501, 1999, 2000, 2001));

test('every credit costs the rate of the band it falls in', () => {
	expect(USD_PER_CREDIT).toBe(rateOf(1));
	fc.assert(
		fc.property(credits, (n) => {
			expect(progressiveCreditCostUsd(n + 1) - progressiveCreditCostUsd(n)).toBeCloseTo(rateOf(n + 1), 8);
		})
	);
});

test('no credits, or fewer, cost nothing and advertise no discount', () => {
	fc.assert(
		fc.property(fc.integer({ min: -6000, max: 0 }), (n) => {
			expect(progressiveCreditCostUsd(n)).toBe(0);
			expect(bundleDiscountPercent(n)).toBeUndefined();
		})
	);
});

test('a bundle advertises the largest whole percent it really saves, and charges the schedule price', () => {
	fc.assert(
		fc.property(credits, (n) => {
			const cost = progressiveCreditCostUsd(n);
			const flat = n * USD_PER_CREDIT;
			const advertised = bundleDiscountPercent(n);
			const percent = advertised ?? 0;
			// Never overstated, and nothing left on the table.
			expect(cost).toBeLessThanOrEqual(flat * (1 - percent / 100) + 1e-9);
			if (n > 0) expect(cost).toBeGreaterThan(flat * (1 - (percent + 1) / 100) - 1e-9);
			expect(advertised === undefined).toBe(percent < 1);
			expect(Number.isInteger(expectedBundlePriceCents(n))).toBe(true);
			expect(Math.abs(expectedBundlePriceCents(n) - cost * 100)).toBeLessThanOrEqual(0.5 + 1e-6);
		})
	);
});

test('a forecast is the cheapest purchase of the bundles on sale that covers the need', () => {
	const sizes = CREDIT_BUNDLES.filter((bundle) => !bundle.hiddenFromPurchase).map((bundle) => bundle.credits);
	expect(sizes).toHaveLength(2);
	const [small, big] = [...sizes].sort((a, b) => a - b);
	fc.assert(
		// Exact multiples of a bundle are their own case.
		fc.property(fc.oneof(fc.integer({ min: -500, max: 30_000 }), fc.integer({ min: 0, max: 40 }).map((n) => n * small)), (needed) => {
			// Brute force over every way of buying the two bundles.
			const options = [];
			for (let a = 0; a <= Math.max(0, Math.ceil(needed / small)); a++) {
				for (let b = 0; b <= Math.max(0, Math.ceil(needed / big)); b++) {
					if (a * small + b * big >= needed) options.push({ credits: a * small + b * big, cents: a * expectedBundlePriceCents(small) + b * expectedBundlePriceCents(big) });
				}
			}
			const cheapest = Math.min(...options.map((option) => option.cents));
			const estimate = purchasableCreditEstimate(needed);
			expect(Math.round(estimate.costUsd * 100)).toBe(cheapest);
			expect(options).toContainEqual({ credits: estimate.credits, cents: cheapest });
			expect(purchasableCreditCostUsd(needed)).toBe(estimate.costUsd);
		})
	);
});

test('the Stripe catalog advertises and charges exactly what the schedule says', () => {
	fc.assert(
		fc.property(fc.shuffledSubarray([...CREDIT_BUNDLES], { minLength: CREDIT_BUNDLES.length }), (catalog) => {
			for (const bundle of catalog) {
				expect(bundle.discountPercent).toBe(bundleDiscountPercent(bundle.credits));
				expect(bundle.priceCents).toBe(expectedBundlePriceCents(bundle.credits));
			}
		})
	);
});
