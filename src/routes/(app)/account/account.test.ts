import fc from 'fast-check';
import { error } from '@sveltejs/kit';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { ENCRYPTION_KEY: 'account-test-key' } }));

import { seedUser, setupTestDb, TEST_OWNER, testDb, wipeTables, postForm } from '$lib/server/testdb';
import { makeCookies } from '$lib/server/testcookies';
import { channels, memberships, organizations, sessions, users } from '$lib/server/db/schema';
import { encrypt } from '$lib/server/crypto';
import { SESSION_COOKIE } from '$lib/server/session';

import { actions, load } from './+page.server';

const TABLES = ['google_revocation_outbox', 'channels', 'sessions', 'invites', 'memberships', 'organizations', 'users'];
setupTestDb(TABLES);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const MAINTENANCE = { user: null, channelCount: 0, maintenance: true, orgRole: null };

test('the account page shows only the signed-in facts and the team channel count, or maintenance', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				channelOrgs: fc.array(fc.constantFrom('org-1', 'org-2'), { maxLength: 5 }),
				orgRole: fc.constantFrom('owner' as const, 'admin' as const, 'member' as const),
				signedIn: fc.boolean(),
				state: fc.constantFrom('up', 'up', 'outage', 'query fails', 'refused')
			}),
			async ({ channelOrgs, orgRole, signedIn, state }) => {
				vi.restoreAllMocks();
				await wipeTables(TABLES);
				const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
				for (const [i, orgId] of channelOrgs.entries()) {
					await testDb().db.insert(channels).values({ id: `UC${i}`, userId: 'someone', orgId, title: 'title', refreshTokenEnc: 'secret-token' });
				}
				const user = signedIn && state !== 'outage' ? { ...TEST_OWNER, orgRole } : null;
				let refusal: unknown;
				if (state === 'refused') {
					try {
						error(418, 'refused');
					} catch (thrown) {
						refusal = thrown;
					}
				}
				if (state === 'query fails' || state === 'refused') {
					vi.spyOn(testDb().db, 'select').mockImplementation(() => {
						throw refusal ?? new Error('database unreachable');
					});
				}

				const run = Promise.resolve(load({ locals: { user, dbDown: state === 'outage' } } as never));

				if (state === 'outage') expect(await run).toEqual(MAINTENANCE);
				else if (!signedIn) await expect(run).rejects.toMatchObject({ status: 401 });
				else if (state === 'refused') await expect(run).rejects.toBe(refusal);
				else if (state === 'query fails') {
					expect(await run).toEqual(MAINTENANCE);
					expect(logged.mock.calls[0]?.[0]).toMatch(/\S/);
				}
				else {
					expect(await run).toEqual({
						user: { displayName: TEST_OWNER.displayName, email: TEST_OWNER.email },
						channelCount: channelOrgs.filter((orgId) => orgId === 'org-1').length,
						maintenance: false,
						orgRole
					});
				}
				expect(logged.mock.calls.length > 0).toBe(signedIn && state === 'query fails');
			}
		),
		{ numRuns: 100 }
	);
});

test('a confirmed deletion erases the account, revokes each grant and signs out; anything else changes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				confirm: fc.constantFrom('on', 'on', 'on', 'off', 'yes', '', undefined),
				signedIn: fc.boolean(),
				eraseFails: fc.boolean(),
				revocationsFail: fc.array(fc.boolean(), { maxLength: 3 })
			}),
			async ({ confirm, signedIn, eraseFails, revocationsFail }) => {
				vi.restoreAllMocks();
				vi.unstubAllGlobals();
				await wipeTables(TABLES);
				const { db, client } = testDb();
				const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
				await seedUser(TEST_OWNER.id);
				await db.insert(organizations).values({ id: 'org-1', name: 'One', personalFor: TEST_OWNER.id });
				await db.insert(memberships).values({ userId: TEST_OWNER.id, orgId: 'org-1', role: 'owner' });
				await db.insert(sessions).values({ id: 'sess-1', userId: TEST_OWNER.id, expiresAt: '2099-01-01T00:00:00.000Z' });
				for (const i of revocationsFail.keys()) {
					await db.insert(channels).values({ id: `UC${i}`, userId: TEST_OWNER.id, orgId: 'org-1', title: 'title', refreshTokenEnc: encrypt(`token-${i}`) });
				}
				const revoked: string[] = [];
				vi.stubGlobal('fetch', async (url: unknown, init: RequestInit) => {
					expect(String(url)).toBe('https://oauth2.googleapis.com/revoke');
					const token = new URLSearchParams(String(init.body)).get('token')!;
					revoked.push(token);
					return new Response('', { status: revocationsFail[Number(token.split('-')[1])] ? 400 : 200 });
				});
				const state = async () => ({
					users: (await db.select().from(users).all()).map((row) => row.googleSub),
					sessions: (await db.select().from(sessions).all()).length,
					channels: (await db.select().from(channels).all()).length
				});
				const before = await state();
				const cookies = makeCookies();
				if (eraseFails) await client.execute("CREATE TRIGGER fail_erase BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'boom'); END");

				let result: unknown;
				try {
					result = await Promise.resolve(
						actions.deleteAccount({
							request: postForm(confirm === undefined ? {} : { confirm }),
							locals: { user: signedIn ? TEST_OWNER : null },
							cookies
						} as never)
					).catch((thrown: unknown) => thrown);
				} finally {
					if (eraseFails) await client.execute('DROP TRIGGER fail_erase');
				}

				if (!signedIn || confirm !== 'on' || eraseFails) {
					if (!signedIn) expect(result).toMatchObject({ status: 401 });
					else if (confirm !== 'on') expect(result).toMatchObject({ status: 400, data: { error: expect.any(String) } });
					else expect(result).toBeInstanceOf(Error);
					// A refusal the person can act on says why.
					if (!signedIn) expect(result).toMatchObject({ body: { message: expect.stringMatching(/\S/) } });
					else if (confirm !== 'on') expect(result).toMatchObject({ data: { error: expect.stringMatching(/\S/) } });
					expect(await state()).toEqual(before);
					expect(revoked).toEqual([]);
					expect(cookies.deleteCalls).toEqual([]);
				} else {
					expect(result).toMatchObject({ status: 303, location: '/account-deleted' });
					expect(await state()).toEqual({ users: [`deleted:${TEST_OWNER.id}`], sessions: 0, channels: 0 });
					// A grant Google refuses to revoke is logged and the others are still revoked.
					expect(revoked.sort()).toEqual(revocationsFail.map((_, i) => `token-${i}`));
					expect(logged.mock.calls.length > 0).toBe(revocationsFail.some(Boolean));
					expect(cookies.deleteCalls).toEqual([{ name: SESSION_COOKIE, opts: { path: '/' } }]);
				}
			}
		),
		{ numRuns: 100 }
	);
});
