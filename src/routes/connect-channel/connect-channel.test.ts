// Finishing a connection: the signed-in admin picks one of the channels that
// their own Google sign-in returned, and only that one is connected.
import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'http://localhost:5173', ENCRYPTION_KEY: 'test-encryption-key' } }));

import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channelIdArb, idArb, MEMBERSHIP_ROLES } from '$lib/server/testarbitraries';
import { makeCookies } from '$lib/server/testcookies';
import { parkPendingChannelPick, readPendingChannelPick } from '$lib/server/channelConnect';
import { decrypt } from '$lib/server/crypto';
import { channels } from '$lib/server/db/schema';
import type { SessionUser } from '$lib/server/session';
import { actions, load } from './+page.server';

setupTestDb(['channels']);

type Reply = { status: number; location?: string; data?: { error?: string }; body?: { message: string } };

const FOREIGN = { userId: 'user-9', orgId: 'org-9', title: 'Not yours', refreshTokenEnc: 'foreign' };

const scenarioArb = fc
	.record({
		pick: fc.record({
			refreshToken: idArb.map((id) => `token-${id}`),
			channels: fc.uniqueArray(fc.record({ id: channelIdArb, title: fc.string({ minLength: 1, maxLength: 20 }) }), { minLength: 1, maxLength: 4, selector: ({ id }) => id })
		}),
		user: fc.oneof({ weight: 9, arbitrary: fc.constantFrom(...MEMBERSHIP_ROLES).map((orgRole): SessionUser => ({ ...TEST_OWNER, orgRole })) }, { weight: 1, arbitrary: fc.constant(null) }),
		// Someone else signed in on the same browser may have started the flow.
		parkedByUser: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, fc.constant(false)),
		state: fc.constantFrom('flow', 'flow', 'flow', 'flow', 'another', null),
		choice: fc.oneof({ weight: 4, arbitrary: fc.nat() }, fc.constantFrom('unknown' as const, 'file' as const, null)),
		// Another team may already have the chosen channel.
		taken: fc.oneof({ weight: 3, arbitrary: fc.constant(false) }, fc.constant(true))
	})
	.map((scenario) => ({ ...scenario, chosen: typeof scenario.choice === 'number' ? scenario.pick.channels[scenario.choice % scenario.pick.channels.length] : null }));
type Scenario = typeof scenarioArb extends fc.Arbitrary<infer T> ? T : never;

function open({ pick, parkedByUser, user }: Scenario) {
	const cookies = makeCookies();
	const starter = parkedByUser ? TEST_OWNER.id : 'someone-else';
	parkPendingChannelPick(cookies as never, 'flow', pick, starter);
	return { cookies, parked: () => readPendingChannelPick(cookies as never, 'flow', starter), locals: { user } };
}

const address = (state: string | null) => new URL(`http://localhost/connect-channel${state === null ? '' : `?state=${state}`}`);
const settle = async (run: () => unknown) => (await Promise.resolve().then(run).catch((thrown: unknown) => thrown)) as Reply;

async function choose(page: ReturnType<typeof open>, { state }: Scenario, value: string | File | null): Promise<Reply> {
	const form = new FormData();
	if (value !== null) form.set('channel', value);
	return settle(() => actions.default({ cookies: page.cookies, request: new Request(address(state), { method: 'POST', body: form }), url: address(state), locals: page.locals } as never));
}

/** Why this visitor may not use the page at all, if so. */
const refusal = ({ user }: Scenario) => (user === null ? 401 : user.orgRole === 'member' ? 403 : null);

test('the page lists the channels of the visitor\'s own flow and nothing else, and never the Google token', async () => {
	await fc.assert(
		fc.asyncProperty(scenarioArb, async (scenario) => {
			const page = open(scenario);
			const reply = await settle(() => load({ cookies: page.cookies, url: address(scenario.state), locals: page.locals } as never));
			expect(JSON.stringify(reply)).not.toContain(scenario.pick.refreshToken);
			if (refusal(scenario)) expect(reply.status).toBe(refusal(scenario));
			else if (scenario.state === 'flow' && scenario.parkedByUser) expect(reply).toEqual({ channels: scenario.pick.channels });
			else expect(reply).toMatchObject({ status: 400, body: { message: expect.stringMatching(scenario.state === null ? /missing state/ : /expired/) } });
			expect(page.parked()).toEqual(scenario.pick);
		})
	);
});

test('a choice connects exactly the chosen channel to the team, once; every other outcome changes nothing and can be tried again', async () => {
	await fc.assert(
		fc.asyncProperty(scenarioArb, async (scenario) => {
			const { pick, choice, chosen, taken, state, parkedByUser } = scenario;
			await wipeTables(['channels']);
			if (taken && chosen) await testDb().db.insert(channels).values({ id: chosen.id, ...FOREIGN });
			const before = await testDb().db.select().from(channels);
			const page = open(scenario);
			const value = chosen?.id ?? (choice === 'file' ? new File([pick.channels[0].id], 'channel') : choice === 'unknown' ? 'UC-unknown' : null);
			const reply = await choose(page, scenario, value);
			const rows = await testDb().db.select().from(channels);

			const expired = state !== 'flow' || !parkedByUser;
			if (refusal(scenario) === null && !expired && chosen && !taken) {
				expect(reply).toMatchObject({ status: 302, location: '/dashboard' });
				expect(rows).toHaveLength(1);
				expect(rows[0]).toMatchObject({ id: chosen.id, title: chosen.title, userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, active: 1 });
				expect(decrypt(rows[0].refreshTokenEnc)).toBe(pick.refreshToken);
				expect(page.parked()).toBeNull();
				// The same flow cannot be used twice.
				expect(await choose(page, scenario, value)).toMatchObject({ status: 400, data: { error: expect.stringMatching(/expired/) } });
			} else {
				if (refusal(scenario)) expect(reply.status).toBe(refusal(scenario));
				else if (expired) expect(reply).toMatchObject({ status: 400, data: { error: expect.stringMatching(/expired/) } });
				else if (!chosen) expect(reply).toMatchObject({ status: 400, data: { error: expect.stringMatching(/listed channels/) } });
				else expect(reply).toMatchObject({ status: 409, data: { error: expect.stringMatching(/different Moderaty team/) } });
				expect(rows).toEqual(before);
				expect(page.parked()).toEqual(pick);
			}
		}),
		{ numRuns: 200 }
	);
});
