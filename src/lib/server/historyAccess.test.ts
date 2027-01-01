import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { ENCRYPTION_KEY: 'test-encryption-key', OPENAI_API_KEY: 'sk-deployment', MODERATY_DEPLOYMENT: 'official-hosted' } as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { encrypt } from '$lib/server/crypto';
import { memberships, organizations, users } from '$lib/server/db/schema';
import { countDbStatements, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { historyAccessError } from './historyAccess';
import { idArb } from './testarbitraries';

const TABLES = ['memberships', 'organizations', 'stripe_subscription_periods', 'users'];
setupTestDb(TABLES);

const OWNER_EMAIL = 'owner@example.test';

test('history needs a listed owner, a usable organization key on lifetime, or credits on any other plan', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				listed: fc.boolean(),
				plan: fc.constantFrom('free', 'hosted', 'lifetime', 'lifetime'),
				credits: fc.option(fc.constantFrom(0, 1, 500), { nil: null }),
				key: fc.option(fc.constantFrom('sk-usable', '', '   '), { nil: null, freq: 3 })
			}),
			async ({ listed, plan, credits, key }) => {
				vi.spyOn(console, 'error').mockImplementation(() => {});
				await wipeTables(TABLES);
				mocks.env.UNLIMITED_ACCESS_EMAILS = listed ? OWNER_EMAIL : 'someone-else@example.test';
				await testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', plan, creditsRemaining: credits, openaiKeyEnc: key === null ? null : encrypt(key) });
				await testDb().db.insert(users).values({ id: 'user-1', googleSub: 'sub-1', email: OWNER_EMAIL, displayName: 'Owner' });
				await testDb().db.insert(memberships).values({ userId: 'user-1', orgId: 'org-1', role: 'owner' });

				const expected = plan === 'lifetime' ? (key?.trim() ? null : 'key') : (credits ?? 0) > 0 ? null : 'purchase';
				const { value, count } = await countDbStatements(testDb().db, () => historyAccessError('org-1'));
				expect(value).toBe(listed ? null : expected);
				// With nobody listed the answer is the same as for a stranger, without looking up the owners.
				if (!listed) {
					mocks.env.UNLIMITED_ACCESS_EMAILS = '';
					const unlisted = await countDbStatements(testDb().db, () => historyAccessError('org-1'));
					expect(unlisted.value).toBe(expected);
					expect(unlisted.count).toBeLessThan(count);
				}
			}
		)
	);
});

test('an organization that cannot be read, or whose stored key is broken, fails loudly instead of asking for a purchase', async () => {
	await fc.assert(
		fc.asyncProperty(idArb, fc.string({ minLength: 1 }), async (orgId, stored) => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			await wipeTables(TABLES);
			mocks.env.UNLIMITED_ACCESS_EMAILS = '';
			await expect(historyAccessError(orgId)).rejects.toThrow(orgId);
			await testDb().db.insert(organizations).values({ id: orgId, name: 'Org', plan: 'lifetime', openaiKeyEnc: stored });
			await expect(historyAccessError(orgId)).rejects.toThrow();
		})
	);
});
