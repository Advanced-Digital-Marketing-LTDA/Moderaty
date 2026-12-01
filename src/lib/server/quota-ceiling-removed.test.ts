import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { variables } from '../../env';
import * as quota from './quota';

// Reply checks are bounded by their per-tick caps and by YouTube's own quota
// refusal. No operator-set unit ceiling gates them, so no runbook or example
// file may ask for one and the app must not read one.
const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const RETIRED = 'REPLY_SWEEP_QUOTA_CEILING';

describe('the reply quota ceiling is gone', () => {
	it('is not a variable the app reads', () => {
		expect(Object.keys(variables)).not.toContain(RETIRED);
	});

	it('has no reader in the quota module', () => {
		expect(Object.keys(quota)).not.toContain('readReplyCeiling');
	});

	it.each(['.env.example', 'README.md', 'docs/COOLIFY.md', 'docs/reply-moderation.md', 'docs/e2e-verification.md', 'src/lib/server/pipeline/SPEC.md'])('%s does not ask for it', (path) => {
		expect(read(path)).not.toContain(RETIRED);
	});
});
