// The Stripe Price catalog. Every Price the app sells is found in Stripe by
// its lookup key, so the operator manages Prices in the Stripe dashboard only:
// to change a price, create the new Price and move the lookup key to it.
// Server-only.

import { env } from '$env/dynamic/private';
import type Stripe from 'stripe';

import { getStripe } from './client';

/** Lookup keys of the hosted plan Prices. Credit bundles use their bundle id. */
export const PLAN_LOOKUP_KEYS = { hosted: 'hosted_monthly', lifetime: 'lifetime' } as const;

/** Every lookup key the app reads, in one Stripe request (Stripe allows up to 10). */
export const CATALOG_LOOKUP_KEYS = ['credits_100', 'credits_500', 'credits_2000', PLAN_LOOKUP_KEYS.hosted, PLAN_LOOKUP_KEYS.lifetime] as const;

/** Active Stripe Prices by lookup key. */
export type StripeCatalog = ReadonlyMap<string, Stripe.Price>;

/**
 * Reads the active Prices carrying the app's lookup keys. A deployment
 * without STRIPE_SECRET_KEY sells nothing (self-hosted), so its catalog is
 * empty; the Usage page says Stripe is not configured. Any Stripe failure
 * throws.
 *
 * @param options - Stripe request options, such as a deadline-bound timeout
 */
export async function loadStripeCatalog(...options: [] | [Stripe.RequestOptions]): Promise<StripeCatalog> {
	if (!env.STRIPE_SECRET_KEY) return new Map();
	const prices = await getStripe().prices.list({ lookup_keys: [...CATALOG_LOOKUP_KEYS], active: true, limit: CATALOG_LOOKUP_KEYS.length }, ...options);
	const catalog = new Map<string, Stripe.Price>();
	for (const price of prices.data) {
		if (typeof price.lookup_key === 'string') catalog.set(price.lookup_key, price);
	}
	return catalog;
}

/** The message a missing lookup key throws; callers match it to tell "not set up" from "set up wrong". */
export function notSetUpMessage(lookupKey: string): string {
	return `Stripe Price with lookup key ${lookupKey} is not set up`;
}

/**
 * The catalog Price for `lookupKey`.
 *
 * @throws If no active Price carries the lookup key
 */
export function catalogPrice(catalog: StripeCatalog, lookupKey: string): Stripe.Price {
	const price = catalog.get(lookupKey);
	if (!price) throw new Error(notSetUpMessage(lookupKey));
	return price;
}
