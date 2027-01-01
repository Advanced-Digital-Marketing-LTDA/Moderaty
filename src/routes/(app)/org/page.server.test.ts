import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { render } from 'svelte/server';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { ENCRYPTION_KEY: 'test-encryption-key' } as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

// testdb must be the first app import: it registers the $lib/server/db mock
// before any module that binds the real database (see its header comment).
import { postForm, seedUser, setupTestDb, TEST_OWNER, testDb, wipeTables } from '$lib/server/testdb';
import { invites, memberships, organizations, sessions } from '$lib/server/db/schema';
import { decrypt } from '$lib/server/crypto';
import { SESSION_COOKIE, type SessionUser } from '$lib/server/session';
import { makeCookies } from '$lib/server/testcookies';

import Page from './+page.svelte';
import { actions, load } from './+page.server';

const TABLES = ['sessions', 'invites', 'memberships', 'organizations', 'users'];
setupTestDb(TABLES);

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const ROLES = ['owner', 'admin', 'member'] as const;
const roleArb = fc.constantFrom(...ROLES);
const planArb = fc.constantFrom('free', 'hosted', 'lifetime');
const userOf = (orgRole: (typeof ROLES)[number]): SessionUser => ({ ...TEST_OWNER, orgRole });
const FUTURE = '2099-01-01T00:00:00.000Z';

/** The signed-in person with the given role in org-1, plus a teammate who is another owner or a member. */
async function seedTeam({ role = 'owner', mate = 'member' as string | null, plan = 'free' } = {}) {
	await wipeTables(TABLES);
	await seedUser(TEST_OWNER.id);
	await testDb().db.insert(organizations).values({ id: 'org-1', name: 'One', plan });
	await testDb().db.insert(memberships).values({ userId: TEST_OWNER.id, orgId: 'org-1', role });
	if (mate) {
		await seedUser('mate');
		await testDb().db.insert(memberships).values({ userId: 'mate', orgId: 'org-1', role: mate });
	}
	await testDb().db.insert(sessions).values({ id: 'sess-1', userId: TEST_OWNER.id, activeOrgId: 'org-1', expiresAt: FUTURE });
	await testDb()
		.db.insert(invites)
		.values({ token: 'open', orgId: 'org-1', role: 'member', createdBy: TEST_OWNER.id, expiresAt: FUTURE });
}

function ctx(user: SessionUser | null, fields: Record<string, string> = {}, cookie = true) {
	const cookies = makeCookies();
	if (cookie) cookies.set(SESSION_COOKIE, 'sess-1', { path: '/' });
	return {
		request: postForm(fields, 'http://localhost/org'),
		locals: { user },
		cookies,
		url: new URL('http://localhost/org')
	} as never;
}

type Result = { status?: number; location?: string; data?: { error: string }; ok?: boolean; inviteToken?: string };
const run = (action: keyof typeof actions, context: never) => actions[action](context) as Promise<Result>;

const stored = async () => {
	const { db } = testDb();
	return {
		organizations: await db.select().from(organizations).orderBy(organizations.id).all(),
		memberships: await db.select().from(memberships).orderBy(memberships.orgId, memberships.userId).all(),
		invites: await db.select().from(invites).orderBy(invites.token).all()
	};
};

test('the page gets the roster, invites only for admins, and never the key itself', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				role: roleArb,
				mate: fc.option(roleArb, { nil: null, freq: 2 }),
				plan: planArb,
				key: fc.option(fc.stringMatching(/^cipher-[a-z]{8}$/), { nil: null, freq: 2 }),
				orgRowGone: fc.boolean(),
				signedIn: fc.boolean(),
				outage: fc.boolean(),
				host: fc.domain()
			}),
			async ({ role, mate, plan, key, orgRowGone, signedIn, outage, host }) => {
				await seedTeam({ role, mate, plan });
				await testDb().db.update(organizations).set({ openaiKeyEnc: key }).where(eq(organizations.id, 'org-1'));
				const orgName = 'One';
				if (orgRowGone) {
					await testDb().client.execute('PRAGMA foreign_keys = OFF');
					await testDb().client.execute("DELETE FROM organizations WHERE id = 'org-1'");
					await testDb().client.execute('PRAGMA foreign_keys = ON');
				}
				const user = signedIn && !outage ? { ...userOf(role), orgName } : null;
				const url = new URL(`https://${host}/org`);
				const view = Promise.resolve(load({ locals: { user, dbDown: outage }, url } as never));
				const inviteBase = `https://${host}/invite/`;

				if (outage) {
					expect(await view).toEqual({
						user: null,
						members: [],
						invites: [],
						inviteBase,
						maintenance: true,
						hasOpenAiKey: false,
						openAiKeyEligible: false
					});
				} else if (!signedIn) {
					await expect(view).rejects.toMatchObject({ status: 401 });
				} else {
					const result = (await view) as { members: unknown[]; invites: unknown[]; user: unknown };
					expect(result).toMatchObject({
						user,
						inviteBase,
						hasOpenAiKey: !orgRowGone && key !== null,
						openAiKeyEligible: !orgRowGone && plan === 'lifetime'
					});
					// A vanished team row leaves the roster and the open invite as they are.
					expect(result.members).toHaveLength(mate ? 2 : 1);
					expect(result.invites).toHaveLength(role === 'member' ? 0 : 1);
					expect(JSON.stringify(result)).not.toContain('cipher-');
				}
			}
		),
		{ numRuns: 200 }
	);
});

const MINIMUM = {
	rename: 'admin',
	invite: 'admin',
	revokeInvite: 'admin',
	remove: 'admin',
	setRole: 'owner',
	setOpenAiKey: 'owner',
	clearOpenAiKey: 'owner',
	createTeam: 'member',
	leave: 'member'
} as const;
const RANK = { member: 0, admin: 1, owner: 2 };
/** Every action with every caller it must turn away: signed out (null), or ranked below its minimum. */
const TURNED_AWAY = (Object.keys(MINIMUM) as (keyof typeof MINIMUM)[]).flatMap((action) =>
	[null, ...(Object.keys(RANK) as (keyof typeof RANK)[]).filter((role) => RANK[role] < RANK[MINIMUM[action]])].map((role) => ({ action, role }))
);

test('each team action is refused below its role, and signed out, before anything happens', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(...TURNED_AWAY),
			async ({ action, role }) => {
				await seedTeam({ role: role ?? 'owner', plan: 'lifetime' });
				const before = await stored();
				const fetchMock = vi.fn();
				vi.stubGlobal('fetch', fetchMock);
				const fields = { name: 'New', role: 'member', token: 'open', userId: 'mate', openAiKey: 'sk-key' };

				await expect(run(action, ctx(role ? userOf(role) : null, fields))).rejects.toMatchObject({
					status: role ? 403 : 401,
					body: { message: expect.stringMatching(/\S/) }
				});

				expect(await stored()).toEqual(before);
				expect(fetchMock).not.toHaveBeenCalled();
			}
		),
		{ numRuns: 150 }
	);
});

test('the form is passed to the team rules as sent, and their refusals come back as form failures', async () => {
	const fieldsArb = fc.record(
		{
			name: fc.constantFrom('', '   ', 'New name', 'x'.repeat(81)),
			role: fc.constantFrom('admin', 'member', 'owner', 'boss'),
			token: fc.constantFrom('open', 'unknown', ''),
			userId: fc.constantFrom('mate', TEST_OWNER.id, 'ghost', '')
		},
		{ requiredKeys: [] }
	);
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom('rename', 'createTeam', 'invite', 'revokeInvite', 'remove', 'setRole', 'leave'),
			fc.constantFrom('owner' as const, 'member' as const, null),
			fieldsArb,
			fc.boolean(),
			async (action, mate, fields, cookie) => {
				await seedTeam({ mate });
				const before = await stored();
				const { name = '', role, token, userId = '' } = fields;
				const badName = name.trim().length < 1 || name.trim().length > 80;

				const settled = await run(action as keyof typeof actions, ctx(TEST_OWNER, fields, cookie)).then(
					(value) => value,
					(thrown: Result) => thrown
				);
				const after = await stored();

				let status: number | undefined;
				if (action === 'rename') status = badName ? 400 : undefined;
				else if (action === 'createTeam') status = badName ? 400 : undefined;
				else if (action === 'invite') status = role === 'owner' || role === 'boss' ? 400 : undefined;
				else if (action === 'revokeInvite') status = token === 'open' ? undefined : 404;
				else if (action === 'remove') {
					status = userId === TEST_OWNER.id ? 400 : userId !== 'mate' || !mate ? 404 : mate === 'owner' ? 403 : undefined;
				} else if (action === 'setRole') {
					const found = userId === TEST_OWNER.id || (userId === 'mate' && mate !== null);
					const next = role ?? '';
					status =
						next !== 'owner' && next !== 'admin' && next !== 'member'
							? 400
							: !found
								? 404
								: userId === TEST_OWNER.id && next !== 'owner' && mate !== 'owner'
									? 400
									: undefined;
				} else status = !cookie ? 401 : mate !== 'owner' ? 400 : 303;

				if (status && status !== 303) {
					expect(settled).toMatchObject({ status, data: { error: expect.any(String) } });
					expect(settled).toMatchObject({ data: { error: expect.stringMatching(/\S/) } });
					expect(after).toEqual(before);
				} else {
					const roleIn = (who: string) => after.memberships.find((m) => m.userId === who && m.orgId === 'org-1')?.role;
					if (action === 'rename') {
						expect(after.organizations[0].name).toBe(name.trim());
					} else if (action === 'createTeam') {
						const team = after.organizations.find((org) => org.id !== 'org-1')!;
						expect(team.name).toBe(name.trim());
						expect(after.memberships).toContainEqual(expect.objectContaining({ orgId: team.id, userId: TEST_OWNER.id, role: 'owner' }));
					} else if (action === 'invite') {
						expect(settled.ok).toBe(true);
						expect(after.invites.find((invite) => invite.token === settled.inviteToken)).toMatchObject({
							orgId: 'org-1',
							role: role ?? 'member'
						});
					} else if (action === 'revokeInvite') {
						expect(after.invites).toEqual([]);
					} else if (action === 'remove') {
						expect(roleIn('mate')).toBeUndefined();
					} else if (action === 'setRole') {
						expect(roleIn(userId)).toBe(role);
					} else {
						expect(settled).toMatchObject({ status: 303, location: '/dashboard' });
						expect(roleIn(TEST_OWNER.id)).toBeUndefined();
						expect(roleIn('mate')).toBe('owner');
					}
				}
			}
		),
		{ numRuns: 600 }
	);
});

test('a data fault is thrown, never shown as a form failure', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z]{1,8}$/).filter((role) => !(role in RANK)), async (role) => {
			await seedTeam({ role });
			await expect(run('invite', ctx(TEST_OWNER, { role: 'member' }))).rejects.toThrow(`unknown membership role: ${role}`);
		}),
		{ numRuns: 100 }
	);
});

test('a team key is stored, encrypted, only for a lifetime owner and only once OpenAI accepts it', async () => {
	const secretArb = fc.stringMatching(/^[a-zA-Z0-9]{8,24}$/);
	const keyArb = fc.oneof(
		{ arbitrary: secretArb.map((secret) => `sk-${secret}`), weight: 6 },
		{ arbitrary: fc.tuple(secretArb, fc.constantFrom(' ', '\n\t')).map(([s, pad]) => `${pad}sk-${s}${pad}`), weight: 2 },
		{ arbitrary: fc.constantFrom(`sk-${'x'.repeat(197)}`, `sk-${'x'.repeat(198)}`), weight: 1 },
		{ arbitrary: fc.oneof(secretArb, fc.constant(''), fc.constant(undefined)), weight: 1 }
	);
	const answerArb = fc.constantFrom(200, 200, 200, 401, 403, 404, 500, 'unreachable');
	await fc.assert(
		fc.asyncProperty(fc.oneof({ arbitrary: fc.constant('lifetime'), weight: 3 }, { arbitrary: planArb, weight: 1 }), keyArb, answerArb, async (plan, key, answer) => {
			await seedTeam({ plan });
			const calls: { url: string; init?: RequestInit }[] = [];
			vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
				calls.push({ url: String(url), init });
				if (answer === 'unreachable') throw new TypeError('fetch failed');
				return new Response('{}', { status: answer as number });
			});
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			logged.mockClear();
			const readKey = async () => (await stored()).organizations[0].openaiKeyEnc;

			vi.useFakeTimers();
			const pending = run('setOpenAiKey', ctx(TEST_OWNER, key === undefined ? {} : { openAiKey: key }));
			await vi.advanceTimersByTimeAsync(30_000); // the retry back-off
			const result = await pending;
			vi.useRealTimers();

			const trimmed = (key ?? '').trim();
			const usable = trimmed.startsWith('sk-') && trimmed.length <= 200;
			const status =
				plan !== 'lifetime' ? 403 : !usable ? 400 : answer === 401 || answer === 403 ? 400 : answer === 200 ? 200 : 502;
			if (plan !== 'lifetime' || !usable) expect(calls).toEqual([]);
			else {
				expect(calls[0].url).toBe('https://api.openai.com/v1/models');
				expect(calls[0].init?.headers).toMatchObject({ authorization: `Bearer ${trimmed}` });
			}
			for (const call of logged.mock.calls) {
				expect(call[0]).toMatch(/\S/);
				for (const argument of call) expect(argument).not.toBeInstanceOf(Error);
				if (trimmed) expect(JSON.stringify(call)).not.toContain(trimmed);
			}
			expect(logged.mock.calls.length > 0).toBe(status === 502);

			if (status !== 200) {
				expect(result).toMatchObject({ status, data: { error: expect.any(String) } });
				expect(result).toMatchObject({ data: { error: expect.stringMatching(/\S/) } });
				expect(await readKey()).toBeNull();
			} else {
				expect(result).toEqual({ ok: true });
				const cipher = (await readKey())!;
				expect(cipher).not.toContain(trimmed);
				expect(decrypt(cipher)).toBe(trimmed);
				expect(await run('clearOpenAiKey', ctx(TEST_OWNER))).toEqual({ ok: true });
				expect(await readKey()).toBeNull();
			}
		}),
		{ numRuns: 300 }
	);
});

test('only an owner is offered the key forms: to set one when eligible, to remove one whenever saved', () => {
	fc.assert(
		fc.property(roleArb, fc.boolean(), fc.boolean(), (role, hasOpenAiKey, openAiKeyEligible) => {
			const data = {
				user: userOf(role),
				members: [],
				invites: [],
				inviteBase: 'http://localhost/invite/',
				hasOpenAiKey,
				openAiKeyEligible,
				maintenance: false
			};
			const body = render(Page, { props: { data, form: null } as never }).body;

			const canSet = role === 'owner' && openAiKeyEligible && !hasOpenAiKey;
			expect(body.includes('action="?/setOpenAiKey"')).toBe(canSet);
			expect(/<label for="openai-key">[\s\S]*<input id="openai-key"[^>]*name="openAiKey"/.test(body)).toBe(canSet);
			expect(body.includes('action="?/clearOpenAiKey"')).toBe(role === 'owner' && hasOpenAiKey);
		})
	);
});
