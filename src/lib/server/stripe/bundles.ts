// Credit-bundle catalog. Each bundle's Stripe Price is found in Stripe by a
// lookup key equal to the bundle id (src/lib/server/stripe/catalog.ts). A
// bundle with no active Price under its lookup key is simply not offered: the
// usage page lists only bundles Stripe sells, and any attempt to buy one
// fails loudly (never silently picks another bundle).

import { bundleDiscountPercent } from '$lib/credit-pricing';
import { catalogPrice, notSetUpMessage, type StripeCatalog } from './catalog';

export interface CreditBundle {
	/** Stable id, e.g. 'credits_100'. Used in Stripe metadata + ledger refs, and as the Stripe Price lookup key. */
	id: string;
	/** Number of comment credits in the bundle. */
	credits: number;
	/** Human label shown on the usage page. */
	label: string;
	/** Bulk discount vs. the 100-credit base price, advertised on the buy button. */
	discountPercent?: number;
	/** Retained for historical grants, excluded from new manual purchases. */
	hiddenFromPurchase?: boolean;
	autoTopupEligible?: boolean;
}

export const CREDIT_BUNDLES: CreditBundle[] = [
	{ id: 'credits_100', credits: 100, label: '100 comments', discountPercent: bundleDiscountPercent(100), hiddenFromPurchase: true },
	{ id: 'credits_500', credits: 500, label: '500 comments', discountPercent: bundleDiscountPercent(500), autoTopupEligible: true },
	{ id: 'credits_2000', credits: 2000, label: '2,000 comments', discountPercent: bundleDiscountPercent(2000), autoTopupEligible: true }
];

/** Whether Stripe sells `bundle` as a one-time USD Price; any other shape is logged loudly and excluded. */
function autoChargeable(catalog: StripeCatalog, bundle: CreditBundle): boolean {
	const price = catalog.get(bundle.id);
	if (!price) return false;
	if (price.currency === 'usd' && price.type === 'one_time') return true;
	console.error(`auto top-up bundle unavailable: Stripe Price with lookup key ${bundle.id} (${price.id}) is not a one-time USD price (currency=${price.currency}, type=${price.type})`);
	return false;
}

export function configuredAutoTopupBundles(catalog: StripeCatalog): CreditBundle[] {
	return CREDIT_BUNDLES.filter((bundle) => bundle.autoTopupEligible && autoChargeable(catalog, bundle));
}

/** Missing/retired selections pause; missing deployment configuration throws before claiming. */
export function autoTopupBundle(catalog: StripeCatalog, choice: string | null): CreditBundle | null {
	const configured = configuredAutoTopupBundles(catalog);
	if (!configured.length) throw new Error(`no eligible auto top-up bundle is configured — ${notSetUpMessage('credits_500')}, and neither is credits_2000`);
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
 * The Stripe Price id for a credit bundle: the active Price carrying the
 * bundle id as its lookup key.
 *
 * @throws If no active Price carries the lookup key
 */
export function bundlePriceId(catalog: StripeCatalog, bundle: CreditBundle): string {
	return catalogPrice(catalog, bundle.id).id;
}

/**
 * Lists credit bundles offered for manual one-time purchase on the usage
 * page — those Stripe sells under their lookup key that are not
 * hiddenFromPurchase.
 */
export function configuredBundles(catalog: StripeCatalog): CreditBundle[] {
	return CREDIT_BUNDLES.filter((bundle) => !bundle.hiddenFromPurchase && catalog.has(bundle.id));
}
