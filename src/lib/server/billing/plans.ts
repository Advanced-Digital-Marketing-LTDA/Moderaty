import type { AdHocPrice } from '$lib/server/stripe/lineItem';

export const HOSTED_INCLUDED_CREDITS = 900;
export const LIFETIME_SLOT_LIMIT = 1000;
export const ACTIVE_SUBSCRIPTION_STATUSES = ['active', 'trialing', 'past_due', 'unpaid'] as const;

export function isActiveSubscriptionStatus(status: unknown): boolean {
	return typeof status === 'string' && ACTIVE_SUBSCRIPTION_STATUSES.includes(status as (typeof ACTIVE_SUBSCRIPTION_STATUSES)[number]);
}

export type PaidPlan = 'hosted' | 'lifetime';

/** What each plan charges. Checkout sends these amounts to Stripe inline. */
export const PLAN_PRICES: Record<PaidPlan, AdHocPrice> = {
	hosted: { name: 'Moderaty hosted plan', cents: 900, monthly: true },
	lifetime: { name: 'Moderaty lifetime plan', cents: 4900 }
};

/**
 * Stripe metadata key holding the comments a paid hosted period includes. New
 * subscriptions carry it themselves; subscriptions sold on a Stripe catalog
 * Price have it on that Price.
 */
export const INCLUDED_CREDITS_METADATA_KEY = 'included_credits';

/**
 * Allowance for one paid hosted renewal, as declared in the metadata of
 * `source` (the subscription or Price it came from). An invalid declaration
 * throws: a renewal must never receive an allowance the customer did not pay
 * for, nor lose the one they did.
 */
export function includedCreditsFromMetadata(source: string, metadata: unknown): number {
	const declared = typeof metadata === 'object' && metadata !== null ? (metadata as Record<string, unknown>)[INCLUDED_CREDITS_METADATA_KEY] : undefined;
	if (typeof declared !== 'string' || !/^[1-9]\d*$/.test(declared)) {
		throw new Error(`Stripe ${source} must carry metadata ${INCLUDED_CREDITS_METADATA_KEY} set to a positive whole number of comments; got ${JSON.stringify(declared)}`);
	}
	return Number(declared);
}
