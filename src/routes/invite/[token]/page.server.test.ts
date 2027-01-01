import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

// testdb must be the first app import: it registers the $lib/server/db mock
// before any module that binds the real database (see its header comment).
import { seedUser, setupTestDb, TEST_OWNER, testDb, wipeTables } from '$lib/server/testdb';
import { invites, memberships, organizations, sessions } from '$lib/server/db/schema';
import { SESSION_COOKIE } from '$lib/server/session';
import { makeCookies } from '$lib/server/testcookies';

import { actions, load } from './+page.server';

const TABLES = ['sessions', 'invites', 'memberships', 'organizations', 'users'];
setupTestDb(TABLES);

const settled = (run: () => unknown) =>
	Promise.resolve()
		.then(run)
		.catch((thrown: unknown) => thrown);

test('an invite link shows its team to anyone who holds it, and joins only a signed-in person', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				deployment: fc.constantFrom('https', 'http', 'misconfigured production'),
				asked: fc.constantFrom('tok', 'tok', 'tok', 'unknown'),
				role: fc.constantFrom('admin', 'member'),
				open: fc.constantFrom('open', 'open', 'used', 'expired'),
				teamName: fc.string({ minLength: 1, maxLength: 20 }),
				signedIn: fc.boolean(),
				cookie: fc.boolean()
			}),
			async ({ deployment, asked, role, open, teamName, signedIn, cookie }) => {
				mocks.env.APP_URL = deployment === 'https' ? 'https://moderaty.example' : 'http://moderaty.example';
				mocks.env.CONTEXT = deployment === 'misconfigured production' ? 'production' : undefined;
				await wipeTables(TABLES);
				const { db } = testDb();
				await seedUser(TEST_OWNER.id);
				await seedUser('inviter');
				await db.insert(organizations).values({ id: 'org-1', name: teamName });
				await db.insert(memberships).values({ userId: 'inviter', orgId: 'org-1', role: 'owner' });
				await db
					.insert(sessions)
					.values({ id: 'sess-1', userId: TEST_OWNER.id, expiresAt: '2099-01-01T00:00:00.000Z' });
				await db.insert(invites).values({
					token: 'tok',
					orgId: 'org-1',
					role,
					createdBy: 'inviter',
					expiresAt: open === 'expired' ? '2020-01-01T00:00:00.000Z' : '2099-01-01T00:00:00.000Z',
					acceptedBy: open === 'used' ? 'inviter' : null
				});
				const user = signedIn ? TEST_OWNER : null;
				const state = async () => ({
					invites: await db.select().from(invites).all(),
					memberships: await db.select().from(memberships).all(),
					sessions: await db.select().from(sessions).all()
				});
				const before = await state();

				const shown = await settled(() => load({ params: { token: asked }, locals: { user } } as never));

				if (asked === 'unknown') expect(shown).toMatchObject({ status: 404, body: { message: expect.stringMatching(/\S/) } });
				else {
					expect(shown).toEqual({
						invite: { orgName: teamName, role, expired: open === 'expired', accepted: open === 'used' },
						signedIn
					});
				}
				expect(await state()).toEqual(before);

				const cookies = makeCookies();
				if (cookie) cookies.set(SESSION_COOKIE, 'sess-1', { path: '/' });
				const seeded = cookies.setCalls.length;
				const result = await settled(() => actions.default({ params: { token: asked }, locals: { user }, cookies } as never));

				const status =
					!signedIn || !cookie
						? 401
						: deployment === 'misconfigured production'
							? 500
							: asked === 'unknown' || open !== 'open'
								? 410
								: 303;
				expect(result).toMatchObject({ status });
				const after = await state();
				if (status !== 303) {
					expect(result).toMatchObject({ body: { message: expect.stringMatching(/\S/) } });
					// A refusal neither spends the invite nor touches the working session.
					expect(after).toEqual(before);
					expect(cookies.setCalls).toHaveLength(seeded);
				} else {
					expect(result).toMatchObject({ location: '/dashboard' });
					expect(after.invites).toMatchObject([{ acceptedBy: TEST_OWNER.id }]);
					expect(after.memberships).toContainEqual(expect.objectContaining({ userId: TEST_OWNER.id, orgId: 'org-1', role }));
					expect(after.sessions).toMatchObject([{ userId: TEST_OWNER.id, activeOrgId: 'org-1' }]);
					const [session] = after.sessions;
					expect(session.id).not.toBe('sess-1');
					expect(cookies.setCalls.at(-1)).toEqual({
						name: SESSION_COOKIE,
						value: session.id,
						opts: {
							path: '/',
							httpOnly: true,
							sameSite: 'lax',
							secure: deployment === 'https',
							expires: new Date(session.expiresAt)
						}
					});
				}
			}
		),
		{ numRuns: 200 }
	);
});
