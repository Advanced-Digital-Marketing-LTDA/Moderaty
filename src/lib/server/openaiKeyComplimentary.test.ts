import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { OPENAI_API_KEY: 'env-openai-key', ENCRYPTION_KEY: 'test-encryption-key', MODERATY_DEPLOYMENT: 'official-hosted' } as Record<string, string | undefined>
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { memberships, organizations, users } from '$lib/server/db/schema';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { resolveOpenAiKey } from './openaiKey';
import './testarbitraries';

const TABLES = ['memberships', 'organizations', 'users'];
setupTestDb(TABLES);

test('a complimentary lifetime organization scores on the deployment key, and an unreadable list gives no key', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.emailAddress(),
			fc.constantFrom('listed', 'unlisted', 'unset'),
			fc.constantFrom('owner', 'member'),
			fc.option(fc.constant('not decryptable')),
			fc.boolean(),
			async (email, list, role, stored, loud) => {
				vi.restoreAllMocks();
				await wipeTables(TABLES);
				const error = vi.spyOn(console, 'error').mockImplementation(() => {});
				await testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', plan: 'lifetime', openaiKeyEnc: stored });
				await testDb().db.insert(users).values({ id: 'user-1', googleSub: 'sub-1', email, displayName: 'User' });
				await testDb().db.insert(memberships).values({ userId: 'user-1', orgId: 'org-1', role });
				mocks.env.UNLIMITED_ACCESS_EMAILS = list === 'unset' ? undefined : list === 'listed' ? email : `other-${email}`;

				const outcome = await resolveOpenAiKey('org-1', { throwOnReadError: loud }).then((key) => ({ key }), (thrown: Error) => ({ thrown }));

				const complimentary = list === 'listed' && role === 'owner';
				if (complimentary) {
					expect(outcome).toEqual({ key: 'env-openai-key' });
					expect(error).not.toHaveBeenCalled();
				} else {
					expect(error).toHaveBeenCalled();
					expectInformativeLogs(error);
					// Without a stored key that can be read, a lifetime organization gets nothing.
					if (loud && list === 'unset') expect(outcome).toMatchObject({ thrown: { message: expect.stringContaining('UNLIMITED_ACCESS_EMAILS') } });
					else if (loud && stored !== null) expect(outcome).toHaveProperty('thrown');
					else expect(outcome).toEqual({ key: undefined });
				}
			}
		)
	);
});
