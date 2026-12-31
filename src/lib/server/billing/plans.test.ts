import fc from 'fast-check';
import { expect, test } from 'vitest';
import '$lib/server/testarbitraries';
import { INCLUDED_CREDITS_METADATA_KEY, includedCreditsFromMetadata, isActiveSubscriptionStatus, ACTIVE_SUBSCRIPTION_STATUSES } from './plans';

const wholeNumber = fc.integer({ min: 1, max: 10_000_000 });
/** Strings that are not a positive whole number written in plain digits. */
const notAWholeNumber = fc.oneof(
	fc.constant(''),
	fc.constant('0'),
	fc.string().filter((value) => !/^[1-9]\d*$/.test(value)),
	wholeNumber.map((n) => `-${n}`),
	wholeNumber.map((n) => `0${n}`),
	wholeNumber.map((n) => ` ${n}`),
	wholeNumber.map((n) => `${n} `),
	wholeNumber.map((n) => `${n}.5`),
	wholeNumber.map((n) => `${n}e2`)
);
const badMetadata = fc.oneof(
	fc.constantFrom(undefined, null),
	fc.oneof(fc.string(), fc.integer(), fc.boolean()),
	fc.dictionary(fc.string().filter((key) => key !== INCLUDED_CREDITS_METADATA_KEY), fc.string()),
	notAWholeNumber.map((value) => ({ [INCLUDED_CREDITS_METADATA_KEY]: value })),
	fc.oneof(wholeNumber, fc.boolean(), fc.constant(null), fc.array(fc.string())).map((value) => ({ [INCLUDED_CREDITS_METADATA_KEY]: value }))
);

test('a renewal grants exactly the declared whole number, whatever else the metadata holds', () => {
	fc.assert(
		fc.property(fc.string(), wholeNumber, fc.dictionary(fc.string(), fc.string()), (source, credits, others) => {
			expect(includedCreditsFromMetadata(source, { ...others, [INCLUDED_CREDITS_METADATA_KEY]: String(credits) })).toBe(credits);
		})
	);
});

test('any other declaration grants nothing and names the source and the key', () => {
	fc.assert(
		fc.property(fc.stringMatching(/^price_[a-z0-9]{6}$/), badMetadata, (source, metadata) => {
			expect(() => includedCreditsFromMetadata(source, metadata)).toThrow(`Stripe ${source} must carry metadata ${INCLUDED_CREDITS_METADATA_KEY}`);
		})
	);
});

test('only the listed subscription statuses count as active', () => {
	const active: readonly unknown[] = ACTIVE_SUBSCRIPTION_STATUSES;
	fc.assert(
		fc.property(fc.oneof(fc.constantFrom(...ACTIVE_SUBSCRIPTION_STATUSES), fc.constantFrom('canceled', 'incomplete', 'incomplete_expired', 'paused'), fc.anything()), (status) => {
			expect(isActiveSubscriptionStatus(status)).toBe(active.includes(status));
		})
	);
});
