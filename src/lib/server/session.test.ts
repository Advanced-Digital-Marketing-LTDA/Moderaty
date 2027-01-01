import * as fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

import { DAY_MS, setupTestDb, testDb, wipeTables } from './testdb';
import { memberships, organizations, sessions, users } from './db/schema';
import { createSession, destroySession, getSessionUser, requireUser, rotateSession, SESSION_TTL_MS } from './session';

const TABLES = ['sessions', 'memberships', 'organizations', 'users'];
setupTestDb(TABLES);

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const HALF = SESSION_TTL_MS / 2;
const role = fc.constantFrom('owner' as const, 'admin' as const, 'member' as const);
const orgId = fc.stringMatching(/^org-[a-z0-9]{1,6}$/);
const word = fc.stringMatching(/^[a-z]{1,8}$/);
// Memberships joined on a handful of instants, so ties happen.
const joined = fc.record({ orgId, name: word, role, plan: fc.constantFrom('free', 'pro', 'lifetime'), day: fc.integer({ min: 0, max: 3 }) });
const teams = (min: number) => fc.uniqueArray(joined, { minLength: min, maxLength: 4, selector: (one) => one.orgId });
// Remaining life in ms, with the two exact edges, and the unreadable values a row could hold.
const life = fc.oneof(
	fc.constantFrom(0, 1, HALF - 1, HALF, HALF + 1),
	fc.integer({ min: -SESSION_TTL_MS, max: SESSION_TTL_MS + DAY_MS })
);
const expiry = fc.oneof({ weight: 8, arbitrary: life }, { weight: 1, arbitrary: fc.constantFrom('', 'not-a-date', 'never') });
const at = (offset: number) => new Date(Date.now() + offset).toISOString();

const rows = async () => (await testDb().db.select().from(sessions).all()).toSorted((a, b) => a.id.localeCompare(b.id));

async function seedPerson(id: string, joins: { orgId: string; name: string; role: 'owner' | 'admin' | 'member'; plan: string; day: number }[], deleted = false) {
	await testDb().db.insert(users).values({ id, googleSub: deleted ? `deleted:${id}` : `sub-${id}`, email: `${id}@example.com`, displayName: `name-${id}` });
	for (const join of joins) {
		await testDb().db.insert(organizations).values({ id: join.orgId, name: join.name, plan: join.plan }).onConflictDoNothing();
		await testDb().db.insert(memberships).values({ userId: id, orgId: join.orgId, role: join.role, createdAt: `2026-01-0${join.day + 1}T00:00:00.000Z` });
	}
}

/** A clock that stands still, so the edges are exact. */
async function freshWorld() {
	vi.useFakeTimers({ toFake: ['Date'] });
	await wipeTables(TABLES);
}

test('a session signs its person in at the right team until it expires, and only its own row ever changes', async () => {
	const info = vi.spyOn(console, 'info').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	await fc.assert(
		fc.asyncProperty(
			teams(0),
			expiry,
			fc.boolean(),
			fc.option(fc.nat()),
			fc.option(orgId),
			async (joins, remaining, deleted, pick, stranger) => {
				await freshWorld();
				await seedPerson('user-a', joins, deleted);
				await seedPerson('user-b', [{ orgId: 'org-bystander', name: 'b', role: 'owner', plan: 'free', day: 0 }]);
				// The session points at one of the person's teams, at one they are not in, or at none.
				const active = pick === null || joins.length === 0 ? stranger : joins[pick % joins.length].orgId;
				const expiresAt = typeof remaining === 'number' ? at(remaining) : remaining;
				await testDb().db.insert(sessions).values([
					{ id: 'token-a', userId: 'user-a', expiresAt, activeOrgId: active },
					{ id: 'token-b', userId: 'user-b', expiresAt: at(DAY_MS), activeOrgId: 'org-gone' }
				]);
				const before = await rows();
				const bystander = before.filter((row) => row.id !== 'token-a');
				info.mockClear();

				const resolving = getSessionUser('token-a');
				const dead = deleted || typeof remaining !== 'number' || remaining <= 0;
				if (dead) {
					expect(await resolving).toBeNull();
					expect(await rows()).toEqual(bystander);
				} else {
					if (joins.length === 0) {
						// A person with no team is broken data: said loudly, never treated as signed out.
						await expect(resolving).rejects.toMatchObject({ status: 500, body: { message: expect.stringMatching(/\S/) } });
						expect(await rows()).toEqual(before);
					} else {
						const oldest = joins.toSorted((a, b) => a.day - b.day || (a.orgId < b.orgId ? -1 : 1))[0];
						const team = joins.find((one) => one.orgId === active) ?? oldest;
						const renewed = remaining < HALF;
						const repaired = active !== null && team.orgId !== active;
						expect(await resolving).toEqual({
							user: { id: 'user-a', email: 'user-a@example.com', displayName: 'name-user-a', plan: team.plan, orgId: team.orgId, orgName: team.name, orgRole: team.role },
							expiresAt: renewed ? at(SESSION_TTL_MS) : expiresAt,
							renewed
						});
						const own = (await rows()).find((row) => row.id === 'token-a')!;
						expect([own.userId, own.activeOrgId, own.expiresAt]).toEqual(['user-a', repaired ? team.orgId : active, renewed ? at(SESSION_TTL_MS) : expiresAt]);
						expect((await rows()).filter((row) => row.id !== 'token-a')).toEqual(bystander);
						expect(info.mock.calls.length).toBe(repaired ? 1 : 0);
					}
				}
			}
		),
		{ numRuns: 300 }
	);
});

const held = fc.array(fc.record({ owner: fc.constantFrom('user-a', 'user-b'), remaining: life }), { maxLength: 5 });
const token = (index: number) => `token-${index}`;

async function seedSessions(list: { owner: string; remaining: number }[]) {
	await seedPerson('user-a', [{ orgId: 'org-a', name: 'a', role: 'owner', plan: 'free', day: 0 }]);
	await seedPerson('user-b', [{ orgId: 'org-b', name: 'b', role: 'owner', plan: 'free', day: 0 }]);
	for (const [index, one] of list.entries()) {
		await testDb().db.insert(sessions).values({ id: token(index), userId: one.owner, expiresAt: at(one.remaining), activeOrgId: null });
	}
}

test('a new session is good for the full term and sweeps out only the sessions that have expired', async () => {
	await fc.assert(
		fc.asyncProperty(held, fc.option(orgId), async (list, active) => {
			await freshWorld();
			await seedSessions(list);
			const survivors = (await rows()).filter((row) => Date.parse(row.expiresAt) > Date.now());

			const made = await createSession('user-a', undefined, active);

			expect(made).toEqual({ token: expect.stringMatching(/^[0-9a-f]{64}$/), expiresAt: at(SESSION_TTL_MS) });
			const after = await rows();
			expect(after.filter((row) => row.id !== made.token)).toEqual(survivors);
			expect(after.find((row) => row.id === made.token)).toMatchObject({ userId: 'user-a', expiresAt: made.expiresAt, activeOrgId: active });
			vi.spyOn(console, 'info').mockImplementation(() => {});
			expect((await getSessionUser(made.token))?.user.id).toBe('user-a');
		})
	);
});

test('signing out ends that session and no other, and an unknown or missing token is nobody', async () => {
	await fc.assert(
		fc.asyncProperty(held, fc.nat(7), fc.string().filter((junk) => !junk.startsWith('token-')), async (list, chosen, junk) => {
			await freshWorld();
			await seedSessions(list);
			const before = await rows();

			expect(await getSessionUser(undefined)).toBeNull();
			expect(await getSessionUser(junk)).toBeNull();
			expect(await rows()).toEqual(before);

			await destroySession(token(chosen));
			expect(await rows()).toEqual(before.filter((row) => row.id !== token(chosen)));
			expect(await getSessionUser(token(chosen))).toBeNull();
		})
	);
});

test('rotating gives the same person a new token with the same expiry, and refuses anyone else’s', async () => {
	await fc.assert(
		fc.asyncProperty(held, fc.nat(7), fc.option(orgId), async (list, chosen, active) => {
			await freshWorld();
			await seedSessions(list);
			const before = await rows();
			const old = before.find((row) => row.id === token(chosen));

			const rotating = rotateSession(token(chosen), 'user-a', active);
			if (old?.userId !== 'user-a') {
				await expect(rotating).rejects.toMatchObject({ status: 401, body: { message: expect.stringMatching(/\S/) } });
				expect(await rows()).toEqual(before);
			} else {
				const next = await rotating;
				expect(next).toEqual({ token: expect.stringMatching(/^[0-9a-f]{64}$/), expiresAt: old.expiresAt });
				expect(next.token).not.toBe(old.id);
				const after = await rows();
				expect(after.filter((row) => row.id !== next.token)).toEqual(before.filter((row) => row.id !== old.id));
				expect(after.find((row) => row.id === next.token)).toMatchObject({ userId: 'user-a', expiresAt: old.expiresAt, activeOrgId: active });
				vi.spyOn(console, 'info').mockImplementation(() => {});
				const resolved = await getSessionUser(next.token);
				expect(resolved?.user.id).toBe(Date.parse(old.expiresAt) > Date.now() ? 'user-a' : undefined);
			}
		})
	);
});

test('a form action gets the signed-in person, and a signed-out request is refused', () => {
	fc.assert(
		fc.property(fc.option(fc.record({ id: word, email: word, displayName: word, plan: word, orgId, orgName: word, orgRole: role })), (user) => {
			if (user) expect(requireUser({ user })).toBe(user);
			else expect(() => requireUser({ user })).toThrow(expect.objectContaining({ status: 401, body: expect.objectContaining({ message: expect.stringMatching(/\S/) }) }));
		})
	);
});
