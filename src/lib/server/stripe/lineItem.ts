import type Stripe from 'stripe';

/** What one unit costs and how Stripe names it on checkout and receipts. */
export type AdHocPrice = { name: string; cents: number; monthly?: boolean };

/**
 * One Checkout line priced by this app. Stripe creates the Price inline, so
 * the only Stripe setup a deployment needs is its secret key.
 */
export function adHocLineItem({ name, cents, monthly = false }: AdHocPrice): Stripe.Checkout.SessionCreateParams.LineItem {
	return {
		price_data: {
			currency: 'usd',
			unit_amount: cents,
			product_data: { name },
			...(monthly ? { recurring: { interval: 'month' as const } } : {})
		},
		quantity: 1
	};
}
