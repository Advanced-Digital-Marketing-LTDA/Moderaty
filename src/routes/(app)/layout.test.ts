import * as fc from 'fast-check';
import { expect, test } from 'vitest';
// testdb must import before anything that pulls in $lib/server/db — its
// vi.mock registers when the module evaluates, and earlier-evaluated modules
// keep the real db.
import { TEST_OWNER, seedConsent, seedUser, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { memberships, organizations } from '$lib/server/db/schema';
import { LEGAL_VERSION } from '$lib/server/legal';
import { SESSION_COOKIE } from '$lib/server/session';
import { makeCookies } from '$lib/server/testcookies';

import { load } from './+layout.server';

const TABLES = ['consents', 'memberships', 'organizations', 'users'];
setupTestDb(TABLES);

async function seedTeams(userId: string, ids: string[]) {
	for (const id of ids) {
		await testDb().db.insert(organizations).values({ id, name: `name of ${id}` });
		await testDb().db.insert(memberships).values({ userId, orgId: id, role: 'owner' });
	}
}

const staleVersion = fc.string({ minLength: 1, maxLength: 8 }).filter((version) => version !== LEGAL_VERSION);
const visit = fc.record({
	signedIn: fc.boolean(),
	dbDown: fc.boolean(),
	cookie: fc.boolean(),
	// The versions of the legal documents this user has accepted.
	accepted: fc.uniqueArray(fc.oneof(staleVersion, fc.constant(LEGAL_VERSION)), { maxLength: 3 }),
	teams: fc.integer({ min: 0, max: 3 }),
	// Someone else's consent and teams never count for this user.
	others: fc.boolean()
});

test('the signed-in app opens only to a user who accepted the current documents, and stays up during a database outage', async () => {
	await fc.assert(
		fc.asyncProperty(visit, async ({ signedIn, dbDown, cookie, accepted, teams, others }) => {
			await wipeTables(TABLES);
			await seedUser(TEST_OWNER.id);
			const own = Array.from({ length: teams }, (_, index) => `org-${index}`);
			await seedTeams(TEST_OWNER.id, own);
			for (const version of accepted) await seedConsent(TEST_OWNER.id, undefined, version);
			if (others) {
				await seedUser('someone-else');
				await seedTeams('someone-else', ['not-mine']);
				await seedConsent('someone-else', undefined, LEGAL_VERSION);
			}
			const cookies = makeCookies();
			if (cookie) cookies.set(SESSION_COOKIE, 'token', { path: '/' });
			const user = signedIn ? TEST_OWNER : null;

			const result = await Promise.resolve(load({ locals: { user, dbDown }, cookies } as never)).then(
				(data) => ({ data: data as { user: unknown; maintenance: boolean; orgs: { orgId: string }[] } }),
				(thrown: { status: number; location: string }) => ({ status: thrown.status, location: thrown.location })
			);

			// Without a session cookie there is no session to protect, so an outage changes nothing.
			if (dbDown && cookie) expect(result).toEqual({ data: { user, orgs: [], maintenance: true } });
			else if (!signedIn) expect(result).toEqual({ status: 302, location: '/login' });
			else if (!accepted.includes(LEGAL_VERSION)) expect(result).toEqual({ status: 302, location: '/consent' });
			else {
				expect(result).toMatchObject({ data: { user, maintenance: false } });
				expect((result as { data: { orgs: { orgId: string }[] } }).data.orgs.map((org) => org.orgId).toSorted()).toEqual(own);
			}
		}),
		{ numRuns: 100 }
	);
});
