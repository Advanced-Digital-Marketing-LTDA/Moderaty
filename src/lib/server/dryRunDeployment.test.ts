// MD-110: one place decides whether this server is a DRY_RUN=true deployment.

import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { isDryRunDeployment } from './dryRunDeployment';
import './testarbitraries';

test('only the exact value true marks a dry-run deployment', () => {
	fc.assert(
		fc.property(fc.oneof(fc.constantFrom('true', 'false', 'TRUE', ' true', '1', '', undefined), fc.string()), (value) => {
			mocks.env.DRY_RUN = value;
			expect(isDryRunDeployment()).toBe(value === 'true');
		})
	);
});
