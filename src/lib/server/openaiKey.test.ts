import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { ENCRYPTION_KEY: 'test-encryption-key', UNLIMITED_ACCESS_EMAILS: '', MODERATY_DEPLOYMENT: 'official-hosted' } as Record<string, string | undefined>
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { expectInformativeLogs } from '$lib/server/testlogs';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { organizations } from '$lib/server/db/schema';
import { encrypt } from '$lib/server/crypto';
import { resolveOpenAiKey } from './openaiKey';
import './testarbitraries';

setupTestDb(['organizations']);

const ORG = 'org-1';
const keyArb = fc.stringMatching(/^sk-[a-z0-9]{1,20}$/);

test('a stored key serves only its lifetime owner, a lifetime organization never spends the deployment key, and an unknown plan gets no key', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				org: fc.constantFrom('none', 'missing', 'unreadable', 'present', 'present', 'present'),
				plan: fc.constantFrom('free', 'hosted', 'lifetime'),
				stored: fc.option(fc.record({ key: keyArb, corrupt: fc.boolean() })),
				envKey: fc.option(keyArb, { nil: undefined }),
				loud: fc.boolean()
			}),
			async (world) => {
				vi.restoreAllMocks();
				await wipeTables(['organizations']);
				mocks.env.OPENAI_API_KEY = world.envKey;
				const error = vi.spyOn(console, 'error').mockImplementation(() => {});
				if (world.org === 'present') {
					const enc = world.stored === null ? null : world.stored.corrupt ? `broken ${world.stored.key}` : encrypt(world.stored.key);
					await testDb().db.insert(organizations).values({ id: ORG, name: 'Org', plan: world.plan, openaiKeyEnc: enc });
				}
				const select = vi.spyOn(testDb().db, 'select');
				if (world.org === 'unreadable') select.mockImplementation(() => {
					throw new Error('database is down');
				});

				const outcome = await resolveOpenAiKey(world.org === 'none' ? null : ORG, { throwOnReadError: world.loud }).then((key) => ({ key }), (thrown: Error) => ({ thrown }));

				const lifetime = world.org === 'present' && world.plan === 'lifetime';
				const unknown = world.org === 'missing' || world.org === 'unreadable';
				const corrupt = lifetime && world.stored?.corrupt === true;
				// Loud callers get the reason for any failed read instead of an absent key.
				if (world.loud && (unknown || corrupt)) {
					expect(outcome).toHaveProperty('thrown');
					if (world.org === 'missing') expect(outcome).toMatchObject({ thrown: { message: `organization not found: ${ORG}` } });
					if (world.org === 'unreadable') expect(outcome).toMatchObject({ thrown: { message: 'database is down' } });
				} else {
					const expected = unknown ? undefined : lifetime ? (world.stored && !corrupt ? world.stored.key : undefined) : world.envKey;
					expect(outcome).toEqual({ key: expected });
				}
				const ignored = world.org === 'present' && world.plan !== 'lifetime' && world.stored !== null;
				const reported = unknown || ignored || (lifetime && (world.stored === null || corrupt));
				expect(error.mock.calls.length > 0).toBe(reported);
				expectInformativeLogs(error);
				for (const [, details] of error.mock.calls) expect(details).toMatchObject({ orgId: ORG });
				// A missing organization is not reported as a failed read.
				if (world.org === 'missing' && !world.loud) expect(error.mock.calls.map(([, details]) => details)).toEqual([{ orgId: ORG }]);
				if (world.org === 'none') expect(select).not.toHaveBeenCalled();
			}
		)
	);
});
