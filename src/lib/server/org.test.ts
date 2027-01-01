import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';

import { seedUser, setupTestDb, testDb, wipeTables } from './testdb';
import { invites, memberships, organizations, sessions } from './db/schema';
import {
	acceptInvite,
	createInvite,
	createOrg,
	ensurePersonalOrg,
	INVITE_TTL_MS,
	leaveOrg,
	listMembers,
	listOpenInvites,
	listOrgMemberships,
	previewInvite,
	removeMember,
	renameOrg,
	resolveActiveOrg,
	revokeInvite,
	setMemberRole,
	switchActiveOrg,
	type OrgRole
} from './org';

const TABLES = ['sessions', 'invites', 'memberships', 'organizations', 'users'];
setupTestDb(TABLES);

afterEach(() => {
	vi.useRealTimers();
});

const USERS = ['u0', 'u1', 'u2', 'u3'];
// A and B are shared teams; P is u0's personal one; "gone" never exists.
const ORGS = ['A', 'B', 'P'];
const FUTURE = '2099-01-01T00:00:00.000Z';

const userArb = fc.constantFrom(...USERS);
const orgArb = fc.oneof(
	{ arbitrary: fc.constant('A'), weight: 6 },
	{ arbitrary: fc.constantFrom('B', 'P', 'gone'), weight: 3 }
);
const roleArb = fc.constantFrom<OrgRole>('owner', 'admin', 'member');
const createdArb = fc.constantFrom('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');

type Membership = { userId: string; orgId: string; role: string; createdAt: string };

/** Each person is or is not in each shared team; inserted in a random order. */
const membershipsArb = fc
	.tuple(
		...USERS.flatMap((userId) =>
			['A', 'B'].map((orgId) =>
				fc.option(fc.record({ userId: fc.constant(userId), orgId: fc.constant(orgId), role: roleArb, createdAt: createdArb }), {
					nil: null,
					// Half empty, so one-person and ownerless teams come up often.
					freq: 2
				})
			)
		),
		createdArb.map((createdAt) => ({ userId: 'u0', orgId: 'P', role: 'owner' as OrgRole, createdAt }))
	)
	.chain((rows) => {
		const present = rows.filter((row) => row !== null);
		return fc.shuffledSubarray(present, { minLength: present.length, maxLength: present.length });
	});

async function seedWorld(rows: Membership[]) {
	await wipeTables(TABLES);
	for (const userId of USERS) await seedUser(userId);
	for (const orgId of ORGS) {
		await testDb().db.insert(organizations).values({ id: orgId, name: orgId, personalFor: orgId === 'P' ? 'u0' : null });
	}
	for (const row of rows) await testDb().db.insert(memberships).values(row);
}

/** One live session per person, acting in whichever team the generator picked. */
async function seedSessions(active: (string | null)[]) {
	const rows = USERS.map((userId, i) => ({ id: `s-${userId}`, userId, activeOrgId: active[i], expiresAt: FUTURE }));
	for (const row of rows) await testDb().db.insert(sessions).values(row);
	return rows.map(({ id, userId, activeOrgId }) => ({ id, userId, activeOrgId }));
}
const activeArb = fc.array(fc.constantFrom(null, ...ORGS), { minLength: USERS.length, maxLength: USERS.length });

const sorted = <T>(rows: T[]) => rows.map((row) => JSON.stringify(row)).sort();
const storedMemberships = async () => sorted(await testDb().db.select().from(memberships).all());
const storedSessions = async () =>
	sorted(
		(await testDb().db.select().from(sessions).all()).map(({ id, userId, activeOrgId }) => ({ id, userId, activeOrgId }))
	);

const status = (run: Promise<unknown>) =>
	run.then(
		() => 200,
		(thrown: { status?: number; body?: { message: string } }) => {
			if (!thrown.status) throw thrown;
			// A refusal always says why.
			expect(thrown.body?.message).toMatch(/\S/);
			return thrown.status;
		}
	);

const roleOf = (rows: Membership[], userId: string, orgId: string) =>
	rows.find((row) => row.userId === userId && row.orgId === orgId)?.role;
const owners = (rows: Membership[], orgId: string) => rows.filter((row) => row.orgId === orgId && row.role === 'owner');
const RANK: Record<string, number> = { member: 0, admin: 1, owner: 2 };

test('roles change, members leave and are removed only as the rules allow, and a team never loses its last owner', async () => {
	const actionArb = fc.record({
		action: fc.constantFrom('set', 'remove', 'leave'),
		caller: userArb,
		target: userArb,
		orgId: orgArb,
		role: fc.constantFrom('owner', 'admin', 'member', 'boss'),
		sessionOf: userArb
	});
	await fc.assert(
		fc.asyncProperty(membershipsArb, activeArb, actionArb, async (rows, active, { action, caller, target, orgId, role, sessionOf }) => {
			await seedWorld(rows);
			let live = await seedSessions(active);
			const mine = roleOf(rows, caller, orgId);
			const theirs = roleOf(rows, target, orgId);
			let expected = 200;
			let after = rows;
			let run: Promise<unknown>;

			if (action === 'set') {
				run = setMemberRole(caller, orgId, target, role as OrgRole);
				if (!mine) expected = 404;
				else if (mine !== 'owner') expected = 403;
				else if (role === 'boss') expected = 400;
				else if (!theirs) expected = 404;
				else if (theirs === 'owner' && role !== 'owner' && owners(rows, orgId).length === 1) expected = 400;
				else {
					after = rows.map((row) => (row.userId === target && row.orgId === orgId ? { ...row, role } : row));
					// A changed role signs that person out everywhere.
					if (theirs !== role) live = live.filter((session) => session.userId !== target);
				}
			} else if (action === 'remove') {
				run = removeMember(caller, orgId, target);
				if (caller === target) expected = 400;
				else if (!mine) expected = 404;
				else if (RANK[mine] < RANK.admin) expected = 403;
				else if (!theirs) expected = 404;
				else if (theirs === 'owner' || (theirs === 'admin' && mine !== 'owner')) expected = 403;
				else after = rows.filter((row) => !(row.userId === target && row.orgId === orgId));
			} else {
				run = leaveOrg(caller, `s-${sessionOf}`, orgId);
				const others = rows.filter((row) => row.orgId === orgId && row.userId !== caller);
				if (!mine) expected = 404;
				else if (others.length === 0 || (mine === 'owner' && !others.some((row) => row.role === 'owner'))) expected = 400;
				else {
					after = rows.filter((row) => !(row.userId === caller && row.orgId === orgId));
					live = live.map((session) =>
						session.userId === caller && session.id === `s-${sessionOf}` && session.activeOrgId === orgId
							? { ...session, activeOrgId: null }
							: session
					);
				}
			}

			expect(await status(run)).toBe(expected);
			expect(await storedMemberships()).toEqual(sorted(after));
			expect(await storedSessions()).toEqual(sorted(live));
			for (const org of ORGS) {
				if (owners(rows, org).length > 0) expect(owners(after, org).length).toBeGreaterThan(0);
			}
		}),
		{ numRuns: 1500 }
	);
});

test('a role change that cannot sign the member out does not happen at all', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(roleArb, { minLength: 2, maxLength: 2 }), async ([from, to]) => {
			const rows = [
				{ userId: 'u0', orgId: 'A', role: 'owner', createdAt: FUTURE },
				{ userId: 'u1', orgId: 'A', role: from, createdAt: FUTURE },
				{ userId: 'u2', orgId: 'A', role: 'owner', createdAt: FUTURE }
			];
			await seedWorld(rows);
			const live = await seedSessions([null, 'A', null, null]);
			await testDb().client.execute(
				`CREATE TRIGGER fail_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'simulated'); END`
			);
			try {
				await expect(setMemberRole('u0', 'A', 'u1', to)).rejects.toThrow();
			} finally {
				await testDb().client.execute('DROP TRIGGER fail_session_delete');
			}
			expect(await storedMemberships()).toEqual(sorted(rows));
			expect(await storedSessions()).toEqual(sorted(live));
		}),
		{ numRuns: 100 }
	);
});

const nameArb = fc.oneof(
	fc.string({ maxLength: 12 }),
	fc.constantFrom('', '   ', 'x'.repeat(80), 'x'.repeat(81)),
	fc.tuple(fc.constantFrom('', ' ', '\t'), fc.integer({ min: 78, max: 82 })).map(([pad, size]) => `${pad}${'n'.repeat(size)}${pad}`)
);
const goodName = (name: string) => name.trim().length >= 1 && name.trim().length <= 80;

test('a team is named within 1–80 characters, by its creator or by an admin of it', async () => {
	await fc.assert(
		fc.asyncProperty(membershipsArb, userArb, orgArb, nameArb, fc.boolean(), async (rows, caller, orgId, name, creating) => {
			await seedWorld(rows);
			const before = await testDb().db.select().from(organizations).all();
			const names = new Map(before.map((org) => [org.id, org.name]));
			if (creating) {
				if (!goodName(name)) {
					expect(await status(createOrg(caller, name))).toBe(400);
				} else {
					const id = await createOrg(caller, name);
					names.set(id, name.trim());
					expect(await testDb().db.select().from(organizations).where(eq(organizations.id, id)).get()).toMatchObject({
						name: name.trim(),
						personalFor: null
					});
					expect(await storedMemberships()).toEqual(
						sorted([
							...rows,
							(await testDb().db.select().from(memberships).where(eq(memberships.orgId, id)).get())!
						])
					);
					expect((await resolveActiveOrg(caller, id))?.org.orgRole).toBe('owner');
				}
			} else {
				const mine = roleOf(rows, caller, orgId);
				const expected = !goodName(name) ? 400 : !mine ? 404 : mine === 'member' ? 403 : 200;
				expect(await status(renameOrg(caller, orgId, name))).toBe(expected);
				if (expected === 200) names.set(orgId, name.trim());
			}
			const after = await testDb().db.select().from(organizations).all();
			expect(new Map(after.map((org) => [org.id, org.name]))).toEqual(names);
		}),
		{ numRuns: 300 }
	);
});

/** Stores the generated invites, timed around now. */
async function seedInvites(open: InviteSpec[], now: number) {
	const issued: (typeof invites.$inferSelect)[] = open.map((invite, i) => ({
		token: `t${i}`,
		orgId: invite.orgId,
		role: invite.role,
		createdBy: 'u0',
		expiresAt: new Date(now + invite.expiresIn).toISOString(),
		acceptedBy: invite.acceptedBy,
		createdAt: new Date(now - invite.age * 1000).toISOString()
	}));
	for (const invite of issued) await testDb().db.insert(invites).values(invite);
	return issued;
}

const inviteArb = fc.record({
	orgId: fc.constantFrom('A', 'A', 'A', 'B', 'P'),
	role: fc.constantFrom('admin', 'member'),
	expiresIn: fc.constantFrom(-1000, 0, 1000, INVITE_TTL_MS, INVITE_TTL_MS),
	acceptedBy: fc.constantFrom(null, null, null, 'u3'),
	age: fc.integer({ min: 0, max: 2 })
});

type InviteSpec = typeof inviteArb extends fc.Arbitrary<infer I> ? I : never;

test('an invite admits one person once, to a shared team, while it is open — and only admins manage it', async () => {
	const anyActionArb = fc.record({
		action: fc.constantFrom('create', 'revoke', 'accept', 'accept', 'preview', 'switch'),
		caller: userArb,
		sessionOf: fc.option(userArb, { nil: undefined, freq: 4 }),
		orgId: orgArb,
		role: fc.constantFrom('admin', 'member', 'owner'),
		pick: fc.nat()
	});
	// The owner of a personal team asking to invite into it must come up in every run.
	const actionArb = fc.oneof(
		{ arbitrary: anyActionArb, weight: 9 },
		{ arbitrary: anyActionArb.map((one) => ({ ...one, action: 'create', caller: 'u0', orgId: 'P' })), weight: 1 }
	);
	await fc.assert(
		fc.asyncProperty(
			membershipsArb,
			activeArb,
			fc.array(inviteArb, { maxLength: 4, size: 'max' }),
			actionArb,
			async (rows, active, open, { action, caller, sessionOf = caller, orgId, role, pick }) => {
				await seedWorld(rows);
				let live = await seedSessions(active);
				vi.useFakeTimers({ toFake: ['Date'] });
				const now = Date.now();
				const issued = await seedInvites(open, now);
				// One pick in five names no invite at all.
				const invite = issued.length > 0 && pick % 5 !== 0 ? issued[pick % issued.length] : undefined;
				const token = invite?.token ?? 'unknown';
				const mine = roleOf(rows, caller, orgId);
				const usable = invite && invite.acceptedBy === null && Date.parse(invite.expiresAt) > now;
				const session = `s-${sessionOf}`;
				let stored = issued;
				let after: Membership[] = rows;

				if (action === 'create') {
					const expected = !mine ? 404 : mine === 'member' ? 403 : role === 'owner' || orgId === 'P' ? 400 : 200;
					if (expected !== 200) {
						expect(await status(createInvite(caller, orgId, role as 'member'))).toBe(expected);
					} else {
						const created = await createInvite(caller, orgId, role as 'member');
						expect(created).toMatch(/^[0-9a-f]{64}$/);
						stored = [
							...issued,
							{
								token: created,
								orgId,
								role,
								createdBy: caller,
								expiresAt: new Date(now + INVITE_TTL_MS).toISOString(),
								acceptedBy: null,
								createdAt: expect.any(String) as unknown as string
							}
						];
					}
				} else if (action === 'revoke') {
					const inviter = invite && roleOf(rows, caller, invite.orgId);
					const expected = !inviter ? 404 : inviter === 'member' ? 403 : 200;
					expect(await status(revokeInvite(caller, token))).toBe(expected);
					if (expected === 200) stored = issued.filter((other) => other.token !== token);
				} else if (action === 'preview') {
					expect(await previewInvite(token)).toEqual(
						invite
							? {
									orgName: invite.orgId,
									role: invite.role,
									expired: Date.parse(invite.expiresAt) <= now,
									accepted: invite.acceptedBy !== null
								}
							: null
					);
				} else {
					const switching = action === 'switch';
					const expected = switching
						? !mine
							? 404
							: sessionOf !== caller
								? 401
								: 200
						: !usable
							? 410
							: invite.orgId === 'P'
								? 400
								: sessionOf !== caller
									? 401
									: 200;
					const run = switching ? switchActiveOrg(caller, session, orgId) : acceptInvite(caller, session, token);
					if (expected !== 200) {
						expect(await status(run)).toBe(expected);
					} else {
						const result = (await run) as { token?: string; orgId?: string; session?: { token: string } };
						const joined = switching ? orgId : invite!.orgId;
						const fresh = switching ? result.token! : result.session!.token;
						if (!switching) {
							expect(result.orgId).toBe(joined);
							stored = issued.map((other) => (other.token === token ? { ...other, acceptedBy: caller } : other));
							// Somebody already in the team keeps the role they have.
							if (!roleOf(rows, caller, joined)) {
								after = [...rows, { userId: caller, orgId: joined, role: invite!.role, createdAt: expect.any(String) as unknown as string }];
							}
						}
						// The old token dies, so it can never act in the new team.
						expect(fresh).not.toBe(session);
						live = [...live.filter((other) => other.id !== session), { id: fresh, userId: caller, activeOrgId: joined }];
					}
				}

				const byToken = (list: typeof issued) => [...list].sort((a, b) => a.token.localeCompare(b.token));
				expect(byToken(await testDb().db.select().from(invites).all())).toEqual(byToken(stored));
				const members = await testDb().db.select().from(memberships).all();
				expect(members).toHaveLength(after.length);
				expect(members).toEqual(expect.arrayContaining(after));
				expect(await storedSessions()).toEqual(sorted(live));
			}
		),
		{ numRuns: 600 }
	);
});

test('teams, rosters and open invites come oldest first, and only to the people allowed to see them', async () => {
	await fc.assert(
		fc.asyncProperty(
			membershipsArb,
			fc.array(inviteArb, { maxLength: 4, size: 'max' }),
			fc.record({ user: userArb, caller: userArb, orgId: orgArb, active: fc.option(orgArb, { nil: null }) }),
			async (rows, open, { user, caller, orgId, active }) => {
			await seedWorld(rows);
			vi.useFakeTimers({ toFake: ['Date'] });
			const now = Date.now();
			const issued = await seedInvites(open, now);
			const mine = roleOf(rows, caller, orgId);
			if (!mine || mine === 'member') {
				expect(await status(listOpenInvites(caller, orgId))).toBe(mine ? 403 : 404);
			} else {
				const listed = issued
					.filter((i) => i.orgId === orgId && i.acceptedBy === null && Date.parse(i.expiresAt) > now)
					.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.token.localeCompare(b.token));
				expect(await listOpenInvites(caller, orgId)).toEqual(
					listed.map(({ token, role, expiresAt }) => ({ token, role, expiresAt }))
				);
			}
			const byAge = (key: 'orgId' | 'userId') => (a: Membership, b: Membership) =>
				a.createdAt.localeCompare(b.createdAt) || a[key].localeCompare(b[key]);
			const teams = rows.filter((row) => row.userId === user).sort(byAge('orgId'));

			expect(await listOrgMemberships(user)).toEqual(
				teams.map((row) => ({ orgId: row.orgId, name: row.orgId, role: row.role }))
			);
			const chosen = teams.find((row) => row.orgId === active) ?? teams[0];
			expect(await resolveActiveOrg(user, active)).toEqual(
				chosen
					? {
							org: { orgId: chosen.orgId, orgName: chosen.orgId, orgRole: chosen.role, plan: 'free' },
							fellBack: active !== null && chosen.orgId !== active
						}
					: null
			);

			if (!roleOf(rows, caller, orgId)) {
				expect(await status(listMembers(caller, orgId))).toBe(404);
			} else {
				expect(await listMembers(caller, orgId)).toEqual(
					rows
						.filter((row) => row.orgId === orgId)
						.sort(byAge('userId'))
						.map((row) => ({ userId: row.userId, displayName: row.userId, role: row.role, isYou: row.userId === caller }))
				);
			}
		}),
		{ numRuns: 400 }
	);
});

test('a role the app does not know fails loudly wherever it is read', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.stringMatching(/^[a-z]{1,8}$/).filter((role) => !(role in RANK)),
			async (role) => {
				await seedWorld([
					{ userId: 'u0', orgId: 'A', role: 'owner', createdAt: FUTURE },
					{ userId: 'u1', orgId: 'B', role, createdAt: FUTURE }
				]);
				await testDb()
					.db.insert(invites)
					.values({ token: 'odd', orgId: 'A', role, createdBy: 'u0', expiresAt: FUTURE });

				for (const read of [() => resolveActiveOrg('u1', null), () => listOrgMemberships('u1')]) {
					await expect(read()).rejects.toThrow(`unknown membership role: ${role}`);
				}
				for (const read of [() => previewInvite('odd'), () => listOpenInvites('u0', 'A')]) {
					await expect(read()).rejects.toThrow(`unknown role: ${role}`);
				}
			}
		),
		{ numRuns: 100 }
	);
});

test('a person gets exactly one personal team however often it is asked for', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string({ minLength: 1, maxLength: 12 }), fc.integer({ min: 1, max: 4 }), async (displayName, times) => {
			await seedWorld([]);
			const ids = new Set<string>();
			for (let i = 0; i < times; i++) ids.add(await ensurePersonalOrg(testDb().db, { id: 'u1', displayName }));

			expect(ids.size).toBe(1);
			const [orgId] = ids;
			expect(await testDb().db.select().from(organizations).where(eq(organizations.personalFor, 'u1')).all()).toMatchObject([
				{ id: orgId, name: displayName }
			]);
			expect(await testDb().db.select().from(memberships).all()).toMatchObject([{ userId: 'u1', orgId, role: 'owner' }]);
		}),
		{ numRuns: 100 }
	);
});
