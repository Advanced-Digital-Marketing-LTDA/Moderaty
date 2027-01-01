import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

// testdb must be the first app import: it registers the $lib/server/db mock,
// and any module that loads the real db first (session.ts, the route) would
// otherwise bind the REAL database — testdb.ts's header documents this.
import { postForm, seedUser, setupTestDb, TEST_OWNER, testDb, wipeTables } from '$lib/server/testdb';
import { memberships, organizations, sessions } from '$lib/server/db/schema';
import { SESSION_COOKIE } from '$lib/server/session';
import { makeCookies } from '$lib/server/testcookies';

import { POST } from './+server';

const TABLES = ['sessions', 'memberships', 'organizations', 'users'];
setupTestDb(TABLES);

test('switching teams replaces the session and its cookie only for a signed-in member, and never strands them', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				deployment: fc.constantFrom('https', 'http', 'misconfigured production'),
				signedIn: fc.boolean(),
				cookie: fc.boolean(),
				target: fc.constantFrom('org-2', 'org-2', 'org-3', 'gone', '', undefined),
				role: fc.constantFrom('owner', 'admin', 'member')
			}),
			async ({ deployment, signedIn, cookie, target, role }) => {
				mocks.env.APP_URL = deployment === 'https' ? 'https://moderaty.example' : 'http://moderaty.example';
				mocks.env.CONTEXT = deployment === 'misconfigured production' ? 'production' : undefined;
				await wipeTables(TABLES);
				const { db } = testDb();
				await seedUser(TEST_OWNER.id);
				// The person belongs to org-1 and org-2, never to org-3.
				for (const id of ['org-1', 'org-2', 'org-3']) await db.insert(organizations).values({ id, name: id });
				for (const orgId of ['org-1', 'org-2']) await db.insert(memberships).values({ userId: TEST_OWNER.id, orgId, role });
				await db
					.insert(sessions)
					.values({ id: 'sess-1', userId: TEST_OWNER.id, activeOrgId: 'org-1', expiresAt: '2099-01-01T00:00:00.000Z' });
				const before = await db.select().from(sessions).all();
				const cookies = makeCookies();
				if (cookie) cookies.set(SESSION_COOKIE, 'sess-1', { path: '/' });
				const seeded = cookies.setCalls.length;

				const result = await Promise.resolve(
					POST({
						request: postForm(target === undefined ? {} : { orgId: target }, 'http://localhost/org/switch'),
						locals: { user: signedIn ? TEST_OWNER : null },
						cookies
					} as never)
				).catch((thrown: unknown) => thrown);

				const status =
					!signedIn || !cookie
						? 401
						: !target
							? 400
							: deployment === 'misconfigured production'
								? 500
								: target !== 'org-2'
									? 404
									: 303;
				expect(result).toMatchObject({ status });
				const after = await db.select().from(sessions).all();
				if (status !== 303) {
					expect(result).toMatchObject({ body: { message: expect.stringMatching(/\S/) } });
					expect(after).toEqual(before);
					expect(cookies.setCalls).toHaveLength(seeded);
				} else {
					expect(result).toMatchObject({ location: '/dashboard' });
					expect(after).toMatchObject([{ userId: TEST_OWNER.id, activeOrgId: 'org-2' }]);
					expect(after[0].id).not.toBe('sess-1');
					expect(cookies.setCalls.at(-1)).toEqual({
						name: SESSION_COOKIE,
						value: after[0].id,
						opts: {
							path: '/',
							httpOnly: true,
							sameSite: 'lax',
							secure: deployment === 'https',
							expires: new Date(after[0].expiresAt)
						}
					});
				}
			}
		),
		{ numRuns: 150 }
	);
});
