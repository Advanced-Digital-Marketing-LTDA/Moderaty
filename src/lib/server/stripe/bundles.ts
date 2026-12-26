// Credit-bundle catalog. Each bundle's price comes from the published credit
// pricing and is sent to Stripe inline, so a deployment with a Stripe secret
// key sells every purchasable bundle and one without it sells none.

import { env } from '$env/dynamic/private';

import { bundleDiscountPercent, expectedBundlePriceCents } from '$lib/credit-pricing';

export interface CreditBundle {
	/** Stable id, e.g. 'credits_100'. Used in Stripe metadata + ledger refs. */
	id: string;
	/** Number of comment credits in the bundle. */
	credits: number;
	/** Human label shown on the usage page. */
	label: string;
	/** Bulk discount vs. the 100-credit base price, advertised on the buy button. */
	discountPercent?: number;
	/** What the bundle charges, in USD cents. */
	priceCents: number;
	/** Retained for historical grants, excluded from new manual purchases. */
	hiddenFromPurchase?: boolean;
	autoTopupEligible?: boolean;
}

export const CREDIT_BUNDLES: CreditBundle[] = [
	{ id: 'credits_100', credits: 100, label: '100 comments', discountPercent: bundleDiscountPercent(100), priceCents: expectedBundlePriceCents(100), hiddenFromPurchase: true },
	{ id: 'credits_500', credits: 500, label: '500 comments', discountPercent: bundleDiscountPercent(500), priceCents: expectedBundlePriceCents(500), autoTopupEligible: true },
	{ id: 'credits_2000', credits: 2000, label: '2,000 comments', discountPercent: bundleDiscountPercent(2000), priceCents: expectedBundlePriceCents(2000), autoTopupEligible: true }
];

export function configuredAutoTopupBundles(): CreditBundle[] {
	return env.STRIPE_SECRET_KEY ? CREDIT_BUNDLES.filter((bundle) => bundle.autoTopupEligible) : [];
}

/** Missing/retired selections pause; a missing Stripe key throws before claiming. */
export function autoTopupBundle(choice: string | null): CreditBundle | null {
	const configured = configuredAutoTopupBundles();
	if (!configured.length) throw new Error('no eligible auto top-up bundle can be charged — STRIPE_SECRET_KEY is not configured');
	return configured.find((bundle) => bundle.id === choice) ?? null;
}

/**
 * Finds a credit bundle by its stable ID.
 *
 * @param id - The stable ID of the bundle to find
 * @returns The matching credit bundle
 * @throws An error if no bundle has the specified ID
 */
export function bundleById(id: string): CreditBundle {
	const bundle = CREDIT_BUNDLES.find((candidate) => candidate.id === id);
	if (!bundle) throw new Error(`unknown credit bundle: ${id}`);
	return bundle;
}

/**
 * Resolves a bundle for a MANUAL one-time purchase. Unlike `bundleById` —
 * which auto top-up and the webhook grant path use intentionally — this
 * rejects `hiddenFromPurchase` catalog entries: their buy button never
 * renders, so a request naming one is crafted and fails loudly (codeant).
 *
 * @param id - The stable ID of the bundle to purchase
 * @returns The matching purchasable credit bundle
 * @throws An error if the bundle is unknown or hidden from purchase
 */
export function purchasableBundleById(id: string): CreditBundle {
	const bundle = bundleById(id);
	if (bundle.hiddenFromPurchase) throw new Error(`credit bundle ${id} is not available for purchase`);
	return bundle;
}

/**
 * Lists credit bundles offered for manual one-time purchase on the usage page.
 *
 * @returns Every bundle not hidden from purchase, or none without a Stripe key
 */
export function configuredBundles(): CreditBundle[] {
	return env.STRIPE_SECRET_KEY ? CREDIT_BUNDLES.filter((bundle) => !bundle.hiddenFromPurchase) : [];
}
