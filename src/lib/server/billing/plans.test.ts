import { describe, expect, test } from 'vitest';
import { HOSTED_INCLUDED_CREDITS, INCLUDED_CREDITS_METADATA_KEY, LIFETIME_SLOT_LIMIT, PLAN_PRICES, includedCreditsFromMetadata } from './plans';

describe('plan catalog', () => {
	test('defines the advertised hosted and lifetime contracts', () => {
		expect(HOSTED_INCLUDED_CREDITS).toBe(900);
		expect(LIFETIME_SLOT_LIMIT).toBe(1000);
		expect(PLAN_PRICES.hosted).toMatchObject({ cents: 900, monthly: true });
		expect(PLAN_PRICES.lifetime.cents).toBe(4900);
		expect(PLAN_PRICES.lifetime.monthly).toBeUndefined();
	});
});

describe('includedCreditsFromMetadata', () => {
	test('reads the declared allowance', () => {
		expect(INCLUDED_CREDITS_METADATA_KEY).toBe('included_credits');
		expect(includedCreditsFromMetadata('price_new', { included_credits: '900' })).toBe(900);
		expect(includedCreditsFromMetadata('price_old', { included_credits: '100' })).toBe(100);
	});

	test.each([
		['no metadata at all', undefined],
		['null metadata', null],
		['metadata without the key', { other: '900' }],
		['an empty value', { included_credits: '' }],
		['a non-numeric value', { included_credits: 'nine hundred' }],
		['zero', { included_credits: '0' }],
		['a negative value', { included_credits: '-100' }],
		['a fractional value', { included_credits: '9.5' }],
		['scientific notation', { included_credits: '9e2' }],
		['surrounding whitespace', { included_credits: ' 900 ' }],
		['a non-string value', { included_credits: 900 }]
	])('rejects %s and names the source and the key', (_name, metadata) => {
		expect(() => includedCreditsFromMetadata('price_bad', metadata)).toThrow(/price_bad.*included_credits/s);
	});
});
