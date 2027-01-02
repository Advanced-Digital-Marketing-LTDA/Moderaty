import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$lib/server/pipeline', () => ({ runChannel: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { snapshot, submit } from '$lib/server/testactions';
import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { idArb, isoTimestampArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { channels } from '$lib/server/db/schema';
import { actions } from './+page.server';

const TABLES = ['channels'];
setupTestDb(TABLES);
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const OFF = { moderateRepliesSince: null, replySweepBoundary: null, replySweepPageToken: null, replySweepLastAt: null, replySweepShortfall: null };
const orNull = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: null, freq: 2 });
/** Reply checks in progress, or off with leftovers of an earlier pass. */
const replyStateArb = fc.record({
	moderateRepliesSince: orNull(isoTimestampArb), replySweepBoundary: orNull(isoTimestampArb), replySweepPageToken: orNull(idArb),
	replySweepLastAt: orNull(isoTimestampArb), replySweepShortfall: orNull(fc.nat(9))
});
/** A ticked box posts 'true' ahead of the hidden 'false'; an unticked one posts only 'false'. */
const TICKED = ['true', 'false'];
const boxArb = fc.constantFrom(TICKED, TICKED, ['false'], ['false']);

const rowOf = (id: string) => testDb().db.select().from(channels).where(eq(channels.id, id)).get();
const save = (enabled: string[], options: Partial<Parameters<typeof submit>[1]> = {}) => submit(actions.setModerateReplies, { id: 'UC1', fields: { enabled }, ...options });
async function arrange(state: Partial<typeof channels.$inferInsert> = {}) {
	await wipeTables(TABLES);
	mocks.env.DRY_RUN = 'false';
	await testDb().db.insert(channels).values(['UC1', 'UC2'].map((id) => ({ id, userId: 'user-1', orgId: 'org-1', title: id, refreshTokenEnc: 'enc', ...state })));
}

test('only the team owner may change reply moderation, only on a channel of the team, and only in a deployment that moderates', async () => {
	const requestArb = fc.oneof(
		fc.record({ why: fc.constant('role'), role: fc.constantFrom('member', 'admin') }),
		fc.record({ why: fc.constantFrom('signed out', 'foreign', 'missing', 'dry run'), role: fc.constant('owner') }),
		fc.record({ why: fc.constant('misconfigured'), role: fc.constant('owner'), dryRun: fc.constantFrom(undefined, '', 'ture', 'TRUE') }),
		fc.record({ why: fc.constant('value'), role: fc.constant('owner'), value: fc.constantFrom<string[][]>([], [''], ['on'], ['maybe'], ['1', 'true']) })
	);
	const STATUS: Record<string, number> = { role: 403, 'signed out': 401, foreign: 404, missing: 404, misconfigured: 500, value: 400, 'dry run': 409 };
	await fc.assert(
		fc.asyncProperty(replyStateArb, boxArb, requestArb, async (state, box, request) => {
			const { why, role } = request;
			await arrange({ ...state, ...(why === 'foreign' ? { orgId: 'org-2' } : {}) });
			if (why === 'dry run') mocks.env.DRY_RUN = 'true';
			if ('dryRun' in request) mocks.env.DRY_RUN = request.dryRun;
			const before = await snapshot(TABLES);
			const user = why === 'signed out' ? null : { ...TEST_OWNER, orgRole: role as 'owner' };
			const reply = save('value' in request ? request.value : box, { user, ...(why === 'missing' ? { id: 'UC-missing' } : {}) });
			if (why === 'value' || why === 'dry run') {
				expect(await reply).toEqual({ status: STATUS[why], data: { scope: 'replies', channelId: 'UC1', error: expect.stringMatching(why === 'value' ? /true.*false/ : /DRY_RUN=false/) } });
			} else await expect(reply).rejects.toMatchObject({ status: STATUS[why], ...(why === 'misconfigured' ? { body: { message: expect.stringContaining('DRY_RUN') } } : {}) });
			expect(await snapshot(TABLES)).toEqual(before);
		})
	);
});

test('after any series of saves the enable time is that of the last switch from off to on, and an open pass survives a repeated save', async () => {
	await fc.assert(
		fc.asyncProperty(replyStateArb, fc.array(fc.tuple(boxArb, fc.integer({ min: 1, max: 90 * 86_400_000 })), { minLength: 1, maxLength: 4 }), async (state, saves) => {
			await arrange(state);
			vi.useFakeTimers({ toFake: ['Date'] });
			const neighbour = await rowOf('UC2');
			let [expected, now] = [(await rowOf('UC1'))!, Date.now()];
			for (const [box, wait] of saves) {
				now += wait;
				vi.setSystemTime(now);
				expect(await save(box)).toMatchObject({ ok: true, scope: 'replies' });
				const at = new Date(now).toISOString();
				if (box !== TICKED) expected = { ...expected, ...OFF };
				else if (expected.moderateRepliesSince === null) expected = { ...expected, ...OFF, moderateRepliesSince: at, replySweepLastAt: at };
				expect(await rowOf('UC1')).toEqual(expected);
			}
			expect(await rowOf('UC2')).toEqual(neighbour);
			vi.useRealTimers();
		})
	);
});

test('a save that fails, or whose channel disappears meanwhile, is reported and the cause stays on the server', async () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	await fc.assert(
		fc.asyncProperty(boxArb, fc.stringMatching(/^upstream [a-z]{6,12}$/), async (enabled, cause) => {
			await arrange();
			error.mockClear();
			const before = await snapshot(TABLES);
			const update = vi.spyOn(testDb().db, 'update').mockImplementation(() => {
				throw new Error(cause);
			});
			const failed = await save(enabled);
			expect(failed).toEqual({ status: 502, data: { scope: 'replies', channelId: 'UC1', error: expect.stringMatching(/\w/) } });
			expect(JSON.stringify(failed)).not.toContain(cause);
			expect(error.mock.calls).toEqual([[expect.any(String), 'UC1', expect.objectContaining({ message: cause })]]);
			expectInformativeLogs(error);
			expect(await snapshot(TABLES)).toEqual(before);

			update.mockImplementation((() => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) })) as never);
			expect(await save(enabled)).toEqual({ status: 404, data: { scope: 'replies', channelId: 'UC1', error: expect.stringMatching(/not found/) } });
			update.mockRestore();
		})
	);
});
