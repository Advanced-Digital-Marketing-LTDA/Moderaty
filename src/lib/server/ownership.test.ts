import fc from 'fast-check';
import { expect, test } from 'vitest';

import { setupTestDb, testDb, TEST_OWNER, wipeTables } from './testdb';
import { channels } from './db/schema';
import { ownedChannel, requireOrgRole } from './ownership';
import type { SessionUser } from './session';

setupTestDb(['channels']);

test('a role gate passes exactly the roles at or above its minimum, and refuses any role it does not know', () => {
	const rank: Record<string, number> = { member: 0, admin: 1, owner: 2 };
	fc.assert(
		fc.property(
			fc.oneof(fc.constantFrom('member', 'admin', 'owner'), fc.stringMatching(/^[a-z]{1,8}$/)),
			fc.constantFrom('admin' as const, 'owner' as const),
			(orgRole, minimum) => {
				const gate = () => requireOrgRole({ ...TEST_OWNER, orgRole } as unknown as SessionUser, minimum);
				if (Object.hasOwn(rank, orgRole) && rank[orgRole] >= rank[minimum]) expect(gate).not.toThrow();
				else expect(gate).toThrowError(expect.objectContaining({ status: 403 }));
			}
		)
	);
});

test('a channel is loaded only for its own team, whoever connected it', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				channelOrg: fc.constantFrom('org-1', 'org-2'),
				connectedBy: fc.constantFrom(TEST_OWNER.id, 'someone-else'),
				asked: fc.constantFrom('UC', 'UC', 'UC-missing'),
				activeOrg: fc.constantFrom('org-1', 'org-2'),
				signedIn: fc.boolean()
			}),
			async ({ channelOrg, connectedBy, asked, activeOrg, signedIn }) => {
				await wipeTables(['channels']);
				await testDb()
					.db.insert(channels)
					.values({ id: 'UC', userId: connectedBy, orgId: channelOrg, title: 'Ch', refreshTokenEnc: 'enc' });
				const locals = { user: signedIn ? { ...TEST_OWNER, orgId: activeOrg } : null };
				const load = ownedChannel(asked, locals);

				if (signedIn && asked === 'UC' && activeOrg === channelOrg) {
					expect(await load).toMatchObject({ id: 'UC', orgId: channelOrg, userId: connectedBy });
				} else {
					// Missing and somebody else's look the same, so nothing leaks.
					await expect(load).rejects.toMatchObject({ status: signedIn ? 404 : 401 });
					const refused = await load.catch((thrown: unknown) => thrown);
					expect(refused).toEqual(await ownedChannel('UC-never', locals).catch((thrown: unknown) => thrown));
				}
			}
		)
	);
});
