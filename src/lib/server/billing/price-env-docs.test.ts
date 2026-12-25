import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { variables } from '../../../env';
import { CATALOG_LOOKUP_KEYS } from '../stripe/catalog';
import { INCLUDED_CREDITS_METADATA_KEY } from './plans';

// Prices live in Stripe only: the app finds each one by its lookup key. An
// operator who sets only what a runbook lists would leave a Price unsold, and
// a renewal on a Price without its allowance metadata is rejected with no
// credits granted, so the runbooks must name the lookup keys and that metadata.
const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');
const RUNBOOKS = ['DEPLOY.md', 'docs/COOLIFY.md', 'docs/stripe-checkout-webhooks.md'];

describe('Stripe Prices are documented where operators set them', () => {
	it('reads no Stripe Price id from an environment variable', () => {
		expect(Object.keys(variables).filter((name) => name.startsWith('STRIPE_PRICE_'))).toEqual([]);
	});

	it('looks up every Price the app sells', () => {
		expect(CATALOG_LOOKUP_KEYS).toEqual(['credits_100', 'credits_500', 'credits_2000', 'hosted_monthly', 'lifetime']);
	});

	it.each(RUNBOOKS)('%s tells operators to set the allowance on the Stripe Price', (path) => {
		expect(read(path)).toContain(INCLUDED_CREDITS_METADATA_KEY);
	});

	it.each(RUNBOOKS)('%s names every Stripe Price lookup key', (path) => {
		const text = read(path);
		const missing = CATALOG_LOOKUP_KEYS.filter((key) => !new RegExp(`\\b${key}\\b`).test(text));
		expect(missing, `${path} does not mention ${missing.join(', ')}`).toEqual([]);
	});

	it.each([...RUNBOOKS, '.env.example', 'README.md'])('%s names no Stripe Price variable', (path) => {
		expect(read(path)).not.toMatch(/\bSTRIPE_PRICE_[A-Z0-9_]+/);
	});
});
