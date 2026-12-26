import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { INCLUDED_CREDITS_METADATA_KEY } from './plans';

// A renewal billed on a catalog Price without its allowance metadata is
// rejected with no credits granted, so the runbooks must name that metadata.
const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

describe('the allowance metadata is documented where operators set up Stripe', () => {
	it.each(['DEPLOY.md', 'docs/COOLIFY.md', 'docs/stripe-checkout-webhooks.md'])('%s tells operators to keep the allowance on the Stripe Price', (path) => {
		expect(read(path)).toContain(INCLUDED_CREDITS_METADATA_KEY);
	});
});
