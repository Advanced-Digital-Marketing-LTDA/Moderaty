import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { deploymentMode, requireDeploymentMode } from './deploymentMode';
import { isOfficialHosted } from './welcomeEnrollment';
import './testarbitraries';

const MODES = ['official-hosted', 'self-hosted'];
/** Anything but a mode, including near misses such as extra spaces or capitals. */
const unknownArb = fc
	.oneof(
		fc.string({ minLength: 1 }),
		fc.tuple(fc.constantFrom(...MODES), fc.constantFrom<(mode: string) => string>((m) => ` ${m}`, (m) => `${m} `, (m) => m.toUpperCase(), (m) => m.slice(1), (m) => `${m}s`)).map(([mode, change]) => change(mode))
	)
	.filter((value) => !MODES.includes(value));

test('a declared mode is read the same by every reader', () => {
	fc.assert(
		fc.property(fc.constantFrom(...MODES), (mode) => {
			mocks.env.MODERATY_DEPLOYMENT = mode;
			expect([deploymentMode(), requireDeploymentMode(), isOfficialHosted()]).toEqual([mode, mode, mode === 'official-hosted']);
		})
	);
});

test('a missing mode stops billing, and everything else reads it as not hosted', () => {
	fc.assert(
		fc.property(fc.constantFrom(undefined, ''), (missing) => {
			mocks.env.MODERATY_DEPLOYMENT = missing;
			expect([deploymentMode(), isOfficialHosted()]).toEqual([undefined, false]);
			expect(() => requireDeploymentMode()).toThrow(/MODERATY_DEPLOYMENT must be set/);
		})
	);
});

test('any other value stops every reader with an error that names the setting', () => {
	fc.assert(
		fc.property(unknownArb, (value) => {
			mocks.env.MODERATY_DEPLOYMENT = value;
			for (const read of [deploymentMode, requireDeploymentMode, isOfficialHosted]) expect(read).toThrow(/MODERATY_DEPLOYMENT must be official-hosted or self-hosted/);
		})
	);
});
