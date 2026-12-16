// MD-110: one place decides whether this server is a DRY_RUN=true deployment.

import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { isDryRunDeployment } from './dryRunDeployment';

test.each([
	{ value: 'true', expected: true },
	{ value: 'false', expected: false },
	{ value: 'TRUE', expected: false },
	{ value: '1', expected: false },
	{ value: undefined, expected: false }
])('only DRY_RUN=true marks a dry-run deployment ($value)', ({ value, expected }) => {
	mocks.env.DRY_RUN = value;
	expect(isDryRunDeployment()).toBe(expected);
});
