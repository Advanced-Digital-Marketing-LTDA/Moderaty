// Test fixtures for the Stripe Price catalog (src/lib/server/stripe/catalog.ts):
// the active Prices a fully set-up Stripe account returns by lookup key.

type CatalogPrice = {
	id: string;
	lookup_key: string;
	active: boolean;
	currency: string;
	type: 'one_time' | 'recurring';
	unit_amount: number | null;
	recurring?: { interval: string; interval_count: number } | null;
	metadata?: Record<string, string>;
};

export function testCatalogPrices(): Record<string, CatalogPrice> {
	return {
		credits_100: { id: 'price_100', lookup_key: 'credits_100', active: true, currency: 'usd', type: 'one_time', unit_amount: 500 },
		credits_500: { id: 'price_500', lookup_key: 'credits_500', active: true, currency: 'usd', type: 'one_time', unit_amount: 2040 },
		credits_2000: { id: 'price_2000', lookup_key: 'credits_2000', active: true, currency: 'usd', type: 'one_time', unit_amount: 6465 },
		hosted_monthly: { id: 'price_hosted', lookup_key: 'hosted_monthly', active: true, currency: 'usd', type: 'recurring', unit_amount: 900, recurring: { interval: 'month', interval_count: 1 } },
		lifetime: { id: 'price_lifetime', lookup_key: 'lifetime', active: true, currency: 'usd', type: 'one_time', unit_amount: 4900 }
	};
}

/** A `prices.list` implementation answering lookup-key queries from `prices`. */
export function priceListFrom(prices: Record<string, CatalogPrice>) {
	return async (params: { lookup_keys?: string[]; active?: boolean }) => ({
		data: Object.values(prices).filter((price) => params.lookup_keys?.includes(price.lookup_key) && (params.active !== true || price.active))
	});
}
