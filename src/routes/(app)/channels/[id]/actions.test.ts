import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	runChannel: vi.fn(),
	// ENCRYPTION_KEY is a synthetic credential fixture, the maintainer-approved exception.
	env: { ENCRYPTION_KEY: 'actions-test-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' } as Record<string, string | undefined>
}));
vi.mock('$lib/server/pipeline', () => ({ runChannel: mocks.runChannel }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { badMonthsArb, expectWindowStart, isPreset, presetArb, snapshot, submit } from '$lib/server/testactions';
import { DAY_MS, TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { futureIsoArb, idArb, isoTimestampArb, pastIsoArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { encrypt } from '$lib/server/crypto';
import { auditLog, channels, comments, moderationActions, organizations, rules } from '$lib/server/db/schema';
import { actions } from './+page.server';

const TABLES = ['moderation_actions', 'comments', 'audit_log', 'rules', 'channels', 'stripe_subscription_periods', 'organizations', 'memberships', 'users'];
setupTestDb(TABLES);

const NOW = Date.now();
const SECRET = 'hrana 502: raw upstream detail';
const roleArb = fc.constantFrom('member', 'admin', 'owner');
const userOf = (orgRole: 'member' | 'admin' | 'owner') => ({ ...TEST_OWNER, orgRole });

let logs: Record<'error' | 'warn' | 'info', ReturnType<typeof vi.spyOn>>;
beforeEach(() => {
	const quiet = (level: 'error' | 'warn' | 'info') => vi.spyOn(console, level).mockImplementation(() => {});
	logs = { error: quiet('error'), warn: quiet('warn'), info: quiet('info') };
});
afterEach(() => {
	expectInformativeLogs(...Object.values(logs));
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const rowOf = (id: string) => testDb().db.select().from(channels).where(eq(channels.id, id)).get();
const everything = () => snapshot(TABLES);

/** The caller's channel UC1 and its neighbour UC2, in an organization that can pay unless told otherwise. */
async function arrange({ channel = {}, org = {} }: { channel?: Partial<typeof channels.$inferInsert>; org?: Partial<typeof organizations.$inferInsert> } = {}) {
	await wipeTables(TABLES);
	// Clearing the spies would hide what earlier inputs logged from the check after the test.
	expectInformativeLogs(...Object.values(logs));
	for (const spy of Object.values(logs)) spy.mockClear();
	mocks.runChannel.mockReset();
	mocks.env.DRY_RUN = 'false';
	await testDb().db.insert(organizations).values([
		{ id: 'org-1', name: 'One', plan: 'free', creditsRemaining: 100, ...org },
		// Another team's money must never pay for this one.
		{ id: 'org-2', name: 'Two', plan: 'free', creditsRemaining: 100 }
	]);
	await testDb().db.insert(channels).values({ id: 'UC1', userId: 'user-1', orgId: 'org-1', title: 'Mine', refreshTokenEnc: 'enc', ...channel });
	await testDb().db.insert(channels).values({ id: 'UC2', userId: 'user-1', orgId: 'org-1', title: 'Neighbour', refreshTokenEnc: 'enc-2' });
}
/** Only UC1's row may differ from the snapshot, and only in the given columns. */
async function expectOnlyChannelChange(before: Awaited<ReturnType<typeof everything>>, row: typeof channels.$inferSelect, changes: Partial<typeof channels.$inferSelect>) {
	expect(await rowOf('UC1')).toEqual({ ...row, ...changes });
	const others = (state: typeof before) => ({ ...state, channels: state.channels.filter(({ id }) => id !== 'UC1') });
	expect(others(await everything())).toEqual(others(before));
}
/** The browser learns that it failed, the server log learns why. */
function expectHiddenCause(reply: unknown) {
	expect(JSON.stringify(reply)).not.toContain(SECRET);
	expect(logs.error.mock.calls).toContainEqual([expect.any(String), 'UC1', expect.objectContaining({ message: SECRET })]);
}

const VALID = {
	setToneLevel: { fields: { toneLevel: '2' }, scope: undefined },
	setProtections: { fields: { protectLgbtqia: 'on', protectWomen: 'on' }, scope: 'protections' },
	setPaused: { fields: { paused: 'true' }, scope: 'pause' },
	analyzeHistory: { fields: { months: '3' }, scope: 'history' },
	dryRun: { fields: { months: '3' }, scope: 'dryRun' },
	disconnectChannel: { fields: { confirm: 'on' }, scope: 'disconnect' }
} as const;

test('no action touches a channel for a signed-out caller, or one that is missing, unnamed or another team\'s', async () => {
	const google = vi.fn();
	vi.stubGlobal('fetch', google);
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(...(Object.keys(VALID) as (keyof typeof VALID)[])),
			fc.constantFrom('signed out', 'foreign', 'missing', 'unnamed'),
			fc.constantFrom(null, 100),
			async (name, caller, creditsRemaining) => {
				await arrange({ org: { creditsRemaining }, channel: caller === 'foreign' ? { orgId: 'org-2' } : {} });
				// The text a mutation run puts in place of an empty default, so an unnamed channel can never match one.
				await testDb().db.insert(channels).values({ id: 'Stryker was here!', userId: 'user-1', orgId: 'org-1', title: 'Decoy', refreshTokenEnc: 'enc' });
				const before = await everything();
				const { fields, scope } = VALID[name];
				const channelId = caller === 'unnamed' ? null : caller === 'missing' ? 'UC-missing' : 'UC1';
				const reply = submit(actions[name], { fields: { ...fields, channelId }, user: caller === 'signed out' ? null : TEST_OWNER });
				if (caller === 'signed out') await expect(reply).rejects.toMatchObject({ status: 401 });
				else {
					const { status, data } = await reply;
					expect(status).toBe(404);
					expect(data!.error).toMatch(/not found/);
					expect(data!.scope).toBe(scope);
					if (scope) expect(data!.channelId).toBe(channelId ?? '');
				}
				expect(await everything()).toEqual(before);
				expect(mocks.runChannel).not.toHaveBeenCalled();
				expect(google).not.toHaveBeenCalled();
			}
		),
		{ numRuns: 150 }
	);
});

test('the sensitivity becomes the chosen level, and any other value is refused and changes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.constantFrom(1, 2), { nil: null }), fc.oneof({ weight: 2, arbitrary: fc.constantFrom('1', '2') }, fc.constantFrom('0', '3', '1.5', ''), fc.string()), roleArb, async (toneLevel, value, role) => {
			await arrange({ channel: { toneLevel } });
			const [before, row] = [await everything(), (await rowOf('UC1'))!];
			const reply = await submit(actions.setToneLevel, { fields: { channelId: 'UC1', toneLevel: value }, user: userOf(role) });
			const valid = [1, 2].includes(Number(value));
			if (valid) expect(reply).toEqual({ ok: true });
			else expect(reply).toMatchObject({ status: 400, data: { error: expect.stringMatching(/1.*2/) } });
			await expectOnlyChannelChange(before, row, valid ? { toneLevel: Number(value) } : {});
		})
	);
});

test('a sensitivity that cannot be saved is reported without the database detail', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.constantFrom(1, 2), { nil: null }), fc.constantFrom('1', '2'), roleArb, async (toneLevel, chosen, role) => {
			await arrange({ channel: { toneLevel } });
			const before = await everything();
			const broken = vi.spyOn(testDb().db, 'update').mockImplementation(() => {
				throw new Error(SECRET);
			});
			const reply = await submit(actions.setToneLevel, { fields: { channelId: 'UC1', toneLevel: chosen }, user: userOf(role) });
			broken.mockRestore();
			expect(reply).toMatchObject({ status: 502, data: { error: expect.stringMatching(/\w/) } });
			expectHiddenCause(reply);
			expect(await everything()).toEqual(before);
		})
	);
});

test('each protection is on exactly when its box is ticked, whatever it was before', async () => {
	const flagArb = fc.constantFrom(0, 1);
	const boxArb = fc.constantFrom('on', null);
	await fc.assert(
		fc.asyncProperty(fc.record({ protectLgbtqia: flagArb, protectWomen: flagArb }), fc.record({ protectLgbtqia: boxArb, protectWomen: boxArb }), roleArb, async (flags, boxes, role) => {
			await arrange({ channel: flags });
			const [before, row] = [await everything(), (await rowOf('UC1'))!];
			expect(await submit(actions.setProtections, { fields: { channelId: 'UC1', ...boxes }, user: userOf(role) })).toEqual({ ok: true });
			await expectOnlyChannelChange(before, row, { protectLgbtqia: boxes.protectLgbtqia ? 1 : 0, protectWomen: boxes.protectWomen ? 1 : 0 });
		})
	);
});

test('pausing and resuming change only the running state, and only a real resume forgets the last verdict', async () => {
	const healthArb = fc.record({ active: fc.constantFrom(0, 1), lastRunStatus: fc.constantFrom('success', 'failed'), lastRunError: fc.constantFrom(null, 'quota'), lastSuccessAt: isoTimestampArb, lastRunAt: isoTimestampArb, cursor: isoTimestampArb });
	await fc.assert(
		fc.asyncProperty(healthArb, fc.constantFrom('true', 'false', 'true', 'false', 'yes', '1', '', null), roleArb, async (health, paused, role) => {
			await arrange({ channel: health });
			const [before, row] = [await everything(), (await rowOf('UC1'))!];
			const reply = await submit(actions.setPaused, { fields: { channelId: 'UC1', paused }, user: userOf(role) });
			if (paused !== 'true' && paused !== 'false') {
				expect(reply).toMatchObject({ status: 400, data: { scope: 'pause', channelId: 'UC1', error: expect.stringMatching(/true.*false/) } });
				await expectOnlyChannelChange(before, row, {});
			} else {
				expect(reply).toEqual({ ok: true, scope: 'pause', channelId: 'UC1', paused: paused === 'true' });
				const resumed = paused === 'false' && health.active === 0;
				await expectOnlyChannelChange(before, row, { active: paused === 'true' ? 0 : 1, ...(resumed ? { lastRunStatus: null, lastRunError: null } : {}) });
			}
		})
	);
});

const scanStateArb = fc.record({ cursor: isoTimestampArb, nextPageToken: fc.option(idArb, { nil: null }), scanCursor: fc.option(isoTimestampArb, { nil: null }), historyScanId: fc.option(idArb, { nil: null }) });
const freeLeaseArb = fc.option(pastIsoArb(NOW), { nil: null });
const envArb = fc.constantFrom('false', 'false', 'false', 'false', 'true', 'ture', '', undefined);

test('a history scan restarts from the chosen window when it can run and is paid for, and otherwise changes nothing', async () => {
	const payerArb = fc.constantFrom(
		{ org: { creditsRemaining: 1 }, denied: null }, { org: { creditsRemaining: 100 }, denied: null },
		{ org: { creditsRemaining: 0 }, denied: 'purchase' }, { org: { plan: 'lifetime', creditsRemaining: 5 }, denied: 'key' }
	);
	await fc.assert(
		fc.asyncProperty(
			fc.record({ scan: scanStateArb, dryRun: envArb, months: fc.oneof({ weight: 4, arbitrary: presetArb.map(String) }, badMonthsArb, fc.constantFrom('all', null)), payer: payerArb, busyUntil: fc.option(futureIsoArb(NOW + 60_000), { nil: null, freq: 2 }), lease: freeLeaseArb, role: roleArb }),
			async ({ scan, dryRun, months, payer, busyUntil, lease, role }) => {
				await arrange({ channel: { ...scan, leaseExpiresAt: busyUntil ?? lease }, org: payer.org });
				mocks.env.DRY_RUN = dryRun;
				const [before, row] = [await everything(), (await rowOf('UC1'))!];
				const request = () => submit(actions.analyzeHistory, { fields: { channelId: 'UC1', months }, user: userOf(role) });
				const refused = async (status: number, error: RegExp, extra = {}) => {
					expect(await request()).toEqual({ status, data: { scope: 'history', channelId: 'UC1', error: expect.stringMatching(error), ...extra } });
					expect(await everything()).toEqual(before);
				};
				if (dryRun !== 'true' && dryRun !== 'false') {
					await expect(request()).rejects.toMatchObject({ status: 500, body: { message: expect.stringContaining('DRY_RUN') } });
					expect(await everything()).toEqual(before);
				} else {
					if (!isPreset(months)) return refused(400, /1, 3, 6, 12, or 24/);
					// A scan planted on a dry-run deployment could never advance.
					if (dryRun === 'true') return refused(409, /DRY_RUN=false/);
					if (payer.denied) {
						await refused(402, payer.denied === 'key' ? /requires your own OpenAI API key/ : /purchase credits/, { historyAccess: payer.denied });
						expect(logs.warn.mock.calls).toEqual([[expect.any(String), { channelId: 'UC1', orgId: 'org-1', reason: payer.denied }]]);
					} else {
						// The run in flight would overwrite the new scan.
						if (busyUntil) return refused(409, /mid-scan/);

						const from = Date.now();
						const reply = await request();
						expect(reply).toEqual({ ok: true, scope: 'history', channelId: 'UC1', months: Number(months) });
						const { cursor, historyScanId } = (await rowOf('UC1'))!;
						expectWindowStart(cursor!, Number(months), from, Date.now());
						await expectOnlyChannelChange(before, row, { cursor, historyBoundary: cursor, nextPageToken: null, scanCursor: null, historyScanId: expect.any(String) as unknown as string });
						expect(historyScanId).not.toBe(scan.historyScanId);
						expect(logs.info.mock.calls).toEqual([[expect.stringMatching(new RegExp(`UC1.*${cursor}`))]]);
						// Each accepted request is billed as its own scan.
						await request();
						expect((await rowOf('UC1'))!.historyScanId).not.toBe(historyScanId);
					}
				}
			}
		),
		{ numRuns: 200 }
	);
});

test('a history request whose access check fails at any step is reported as unverified, never as unpaid', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('free', 'lifetime'), fc.nat(), async (plan, step) => {
			await arrange({ org: { plan, openaiKeyEnc: encrypt('sk-stored') } });
			const db = testDb().db;
			const select = db.select.bind(db);
			const request = () => submit(actions.analyzeHistory, { fields: { channelId: 'UC1', months: '3' } });
			const reads = vi.spyOn(db, 'select');
			expect(await request()).toMatchObject({ ok: true });
			const failing = step % reads.mock.calls.length;
			reads.mockReset();
			const before = await everything();
			for (let read = 0; read < failing; read++) reads.mockImplementationOnce(select as typeof db.select);
			reads.mockImplementationOnce(() => {
				throw new Error(SECRET);
			});
			reads.mockImplementation(select as typeof db.select);
			const reply = await request();
			reads.mockRestore();
			expect(reply).toEqual({ status: 503, data: { scope: 'history', channelId: 'UC1', error: expect.stringMatching(/\w/) } });
			expectHiddenCause(reply);
			expect(await everything()).toEqual(before);
		}),
		{ numRuns: 100 }
	);
});

test('a stored key that cannot be read, or a lost organization, is an unverified check too', async () => {
	// A string is a stored key that cannot be decrypted; null is an organization that is gone.
	const damage = fc.option(fc.stringMatching(/^[a-z-]{1,24}$/));
	await fc.assert(
		fc.asyncProperty(damage, presetArb.map(String), async (unreadable, months) => {
			await arrange({ org: unreadable === null ? {} : { plan: 'lifetime', openaiKeyEnc: unreadable } });
			if (unreadable === null) await testDb().db.delete(organizations).where(eq(organizations.id, 'org-1'));
			const before = await everything();
			expect(await submit(actions.analyzeHistory, { fields: { channelId: 'UC1', months } })).toMatchObject({ status: 503, data: { scope: 'history' } });
			expect(await everything()).toEqual(before);
			expect(logs.error).toHaveBeenCalledWith(expect.any(String), 'UC1', expect.any(Error));
		})
	);
});

const previewArb = fc.record({
	months: fc.oneof({ weight: 4, arbitrary: presetArb.map(String) }, fc.constantFrom('all', null), badMonthsArb),
	dryRun: fc.constantFrom('false', 'false', 'false', 'true', 'true', 'ture', undefined),
	funded: fc.boolean(),
	freeRunSpent: fc.constantFrom(false, false, false, true),
	refusal: fc.constantFrom(null, null, null, null, null, 'busy', 'paused', 'used'),
	drain: fc.option(fc.record({ dryRunBoundary: isoTimestampArb, dryRunPageToken: idArb }), { nil: { dryRunBoundary: null, dryRunPageToken: null }, freq: 2 }),
	outcome: fc.constantFrom('complete', 'more', 'out of time', 'skipped', 'throws'),
	leaseLost: fc.boolean(),
	counts: fc.record({ fetched: fc.nat(100), acted: fc.nat(100), queued: fc.nat(100) }),
	role: roleArb
});
const REFUSED = { busy: { leaseExpiresAt: new Date(NOW + DAY_MS).toISOString() }, paused: { active: 0 }, used: { moderationDryRunUsedAt: new Date(NOW - DAY_MS).toISOString() } };
const RUN = { complete: { windowComplete: true, windowNextPageToken: null }, more: { windowComplete: false, windowNextPageToken: 'page-2' }, 'out of time': { partial: true }, skipped: { skipped: true }, throws: {} };

test('a preview runs once on a usable channel, hands a longer window to the background, and a refused one changes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(previewArb, async ({ months, dryRun, funded, freeRunSpent, refusal, drain, outcome, leaseLost, counts, role }) => {
			const spentAt = freeRunSpent ? new Date(NOW - DAY_MS).toISOString() : null;
			await arrange({ org: { creditsRemaining: funded ? 5 : null, freeDryRunUsedAt: spentAt }, channel: { ...drain, ...(refusal ? REFUSED[refusal] : {}) } });
			mocks.env.DRY_RUN = dryRun;
			const [before, row] = [await everything(), (await rowOf('UC1'))!];
			const stolen = new Date(NOW + 2 * DAY_MS).toISOString();
			const result = { ...counts, partial: false, skipped: false, dryRun: true, ...RUN[outcome] };
			let held: string | null = null;
			mocks.runChannel.mockImplementation(async () => {
				held = (await rowOf('UC1'))!.leaseExpiresAt;
				if (leaseLost) await testDb().db.update(channels).set({ leaseExpiresAt: stolen }).where(eq(channels.id, 'UC1'));
				if (outcome === 'throws') throw new Error(SECRET);
				return result;
			});
			const from = Date.now();
			const request = submit(actions.dryRun, { fields: { channelId: 'UC1', months }, user: userOf(role) });

			if (dryRun !== 'true' && dryRun !== 'false') await expect(request).rejects.toMatchObject({ status: 500, body: { message: expect.stringContaining('DRY_RUN') } });
			const window = months ?? '3';
			const validWindow = window === 'all' || isPreset(window);
			const spent = !funded && freeRunSpent && refusal !== 'used';
			if ((dryRun !== 'true' && dryRun !== 'false') || !validWindow || refusal || spent) {
				if (dryRun === 'true' || dryRun === 'false') {
					const [status, error] = !validWindow ? [400, /1, 3, 6, 12, or 24.*all time/] : spent ? [402, /one free dry run/] : [409, refusal === 'used' ? /already used/ : new RegExp(refusal!)];
					expect(await request).toEqual({ status, data: { scope: 'dryRun', channelId: 'UC1', error: expect.stringMatching(error) } });
				}
				expect(mocks.runChannel).not.toHaveBeenCalled();
				expect(await everything()).toEqual(before);
			} else {
				const reply = await request;
				const to = Date.now();
				const chosen = window === 'all' ? 'all' : Number(window);
				expect(mocks.runChannel.mock.calls).toEqual([['UC1', {
					deadline: expect.any(Number), forceDryRun: true, window: { boundary: expect.any(String), pageToken: null },
					claim: { orgId: 'org-1', refreshTokenEnc: 'enc', leaseExpiresAt: held }, ...(funded ? {} : { maxPages: 1 })
				}]]);
				const { deadline, window: { boundary } } = mocks.runChannel.mock.calls[0][1];
				expect(deadline).toBeGreaterThanOrEqual(from + 20_000);
				expect(deadline).toBeLessThanOrEqual(to + 20_000);
				// The channel stays claimed for as long as the preview may run.
				expect(Date.parse(held!)).toBeGreaterThan(deadline);
				expectWindowStart(boundary, chosen, from, to);

				// Only a paid preview that still owns the channel may touch the background window.
				const mayDrain = funded && !leaseLost;
				const background = funded && (outcome === 'more' || outcome === 'out of time');
				const drained = mayDrain && outcome === 'complete' ? { dryRunBoundary: null, dryRunPageToken: null } : mayDrain && background ? { dryRunBoundary: boundary, dryRunPageToken: outcome === 'more' ? 'page-2' : null } : {};
				expect(await rowOf('UC1')).toEqual({ ...row, moderationDryRunUsedAt: expect.any(String), leaseExpiresAt: leaseLost ? stolen : null, ...drained });
				const after = await everything();
				expect(after.organizations).toEqual(before.organizations.map((org) => (org.id === 'org-1' && !funded ? { ...org, free_dry_run_used_at: expect.any(String) } : org)));
				if (outcome === 'throws') {
					expect(reply).toEqual({ status: 502, data: { scope: 'dryRun', channelId: 'UC1', attempted: true, error: expect.stringMatching(/used your one free/) } });
					expectHiddenCause(reply);
				} else expect(reply).toEqual({ ok: true, scope: 'dryRun', channelId: 'UC1', months: chosen, boundary, dryRunUsed: true, ...result, background, capped: !funded });

				// Trying again is refused: the channel's run is spent, and so is an unpaid organization's only one.
				await testDb().db.update(channels).set({ leaseExpiresAt: null }).where(eq(channels.id, 'UC1'));
				expect(await submit(actions.dryRun, { fields: { channelId: 'UC1' } })).toMatchObject({ status: 409 });
				if (!funded) expect(await submit(actions.dryRun, { fields: { channelId: 'UC2' } })).toMatchObject({ status: 402 });
				expect(mocks.runChannel).toHaveBeenCalledTimes(1);
			}
		}),
		{ numRuns: 250 }
	);
});

test('of any number of simultaneous previews exactly one runs', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (clicks) => {
			await arrange();
			mocks.runChannel.mockResolvedValue({ windowComplete: true });
			const replies = await Promise.all(Array.from({ length: clicks }, () => submit(actions.dryRun, { fields: { channelId: 'UC1' } })));
			expect(replies.filter(({ ok }) => ok)).toHaveLength(1);
			expect(replies.filter(({ status }) => status === 409)).toHaveLength(clicks - 1);
			expect(mocks.runChannel).toHaveBeenCalledTimes(1);
		}),
		{ numRuns: 100 }
	);
});

test('a refused preview that cannot give the free run back says both, and one that cannot start hides the cause', async () => {
	const request = (months: string) => submit(actions.dryRun, { fields: { channelId: 'UC1', months } });
	const unpaidAndBusy = { org: { creditsRemaining: null }, channel: REFUSED.busy };
	const LOST = {
		'the release fails': { trigger: `BEFORE UPDATE ON organizations WHEN NEW.free_dry_run_used_at IS NULL BEGIN SELECT RAISE(ABORT, '${SECRET}'); END`, logged: { orgId: 'org-1', cause: expect.any(Error) } },
		'a newer claim holds the run': { trigger: `AFTER UPDATE ON organizations WHEN NEW.free_dry_run_used_at IS NOT NULL BEGIN UPDATE organizations SET free_dry_run_used_at = 'newer' WHERE id = NEW.id; END`, logged: { orgId: 'org-1' } }
	};
	await fc.assert(
		fc.asyncProperty(presetArb.map(String), fc.constantFrom(...(Object.keys(LOST) as (keyof typeof LOST)[])), async (months, lossName) => {
			await arrange(unpaidAndBusy);
			const usual = String((await request(months)).data!.error);
			expect(logs.error).not.toHaveBeenCalled();
			const { trigger, logged } = LOST[lossName];
			await arrange(unpaidAndBusy);
			await testDb().client.execute(`CREATE TRIGGER lose_run ${trigger}`);
			try {
				const lost = String((await request(months)).data!.error);
				expect(lost.startsWith(usual)).toBe(true);
				expect(lost.length).toBeGreaterThan(usual.length);
				expect(lost).not.toContain(SECRET);
				expect(logs.error.mock.calls).toEqual([[expect.any(String), logged]]);
			} finally {
				await testDb().client.execute('DROP TRIGGER lose_run');
			}

			await arrange();
			const broken = vi.spyOn(testDb().db, 'update').mockImplementation(() => {
				throw new Error(SECRET);
			});
			const reply = await request(months);
			broken.mockRestore();
			expect(reply).toEqual({ status: 500, data: { scope: 'dryRun', channelId: 'UC1', error: expect.stringMatching(/\w/) } });
			expectHiddenCause(reply);
			expect(mocks.runChannel).not.toHaveBeenCalled();
		})
	);
});

/** One row in every table a channel owns, so a partial erase shows. */
async function seedOwnedRows(channelId: string) {
	const commentId = `c-${channelId}`;
	await testDb().db.insert(rules).values({ channelId, type: 'regex', pattern: 'spam', action: 'reject' });
	await testDb().db.insert(comments).values({ id: commentId, channelId, text: 'hello', publishedAt: '2026-01-01T00:00:00.000Z', status: 'rejected', decidedBy: 'rule' });
	await testDb().db.insert(auditLog).values({ channelId, commentId, action: 'reject', reason: 'spam', actor: 'auto' });
	await testDb().db.insert(moderationActions).values({ commentId, channelId, action: 'reject', reason: 'spam', state: 'completed' });
}

test('disconnecting asks an admin to confirm, revokes the grant and erases that channel only, even when Google refuses', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({ role: roleArb, confirm: fc.constantFrom('on', 'on', 'on', 'yes', null), token: fc.option(idArb, { nil: null, freq: 3 }), google: fc.constantFrom('ok', 'ok', 'refuses', 'offline', 'moves channel') }),
			async ({ role, confirm, token, google }) => {
				await arrange({ channel: { refreshTokenEnc: token === null ? 'not-ciphertext' : encrypt(token) } });
				for (const id of ['UC1', 'UC2']) await seedOwnedRows(id);
				const revoke = vi.fn(async (_url: string, _init: RequestInit) => {
					if (google === 'offline') throw new Error(SECRET);
					if (google === 'moves channel') await testDb().db.update(channels).set({ orgId: 'org-2' }).where(eq(channels.id, 'UC1'));
					return new Response('', { status: google === 'refuses' ? 400 : 200 });
				});
				vi.stubGlobal('fetch', revoke);
				const before = await everything();
				const request = submit(actions.disconnectChannel, { fields: { channelId: 'UC1', confirm }, user: userOf(role) });

				if (role === 'member' || confirm !== 'on') {
					if (role === 'member') await expect(request).rejects.toMatchObject({ status: 403 });
					else expect(await request).toEqual({ status: 400, data: { scope: 'disconnect', channelId: 'UC1', error: expect.stringMatching(/confirm/) } });
					expect(revoke).not.toHaveBeenCalled();
					expect(await everything()).toEqual(before);
				} else {
					if (token !== null && google === 'moves channel') {
						// Another team took the channel over meanwhile: its data is not ours to erase.
						await expect(request).rejects.toThrow(/tenancy changed/);
						expect(await everything()).toEqual({ ...before, channels: before.channels.map((row) => (row.id === 'UC1' ? { ...row, org_id: 'org-2' } : row)) });
					} else {
						await expect(request).rejects.toMatchObject({ status: 303, location: '/dashboard' });
						expect(revoke.mock.calls.map(([url, { body }]) => [String(url), (body as URLSearchParams).get('token')])).toEqual(token === null ? [] : [['https://oauth2.googleapis.com/revoke', token]]);
						const kept = Object.entries(before).map(([table, rows]) => [table, rows.filter((row) => row.id !== 'UC1' && row.channel_id !== 'UC1')]);
						expect(await everything()).toEqual(Object.fromEntries(kept));
						if (token === null || google !== 'ok') expect(logs.error).toHaveBeenCalledWith(expect.any(String), 'UC1', expect.any(Error));
						else expect(logs.error).not.toHaveBeenCalled();
						expect(logs.info).toHaveBeenCalledWith(expect.stringMatching(/UC1.*user-1/));
					}
				}
			}
		),
		{ numRuns: 100 }
	);
});
