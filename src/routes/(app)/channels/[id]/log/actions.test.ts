import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: { GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' } as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/crypto', () => ({ decrypt: (enc: string) => `decrypted:${enc}` }));

import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { snapshot, submit } from '$lib/server/testactions';
import { COMMENT_DECIDERS, idArb, isoTimestampArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { auditLog, channels, comments, moderationActions } from '$lib/server/db/schema';
import { CLAIM_CHANNEL, commentRow, seedAudit, seedClaim, seedComment, seedOwnedChannel } from '$lib/server/pipeline/claim-fixtures';
import { runEnforcement } from '$lib/server/pipeline/enforcement';
import { createFakeYoutube, modelRemote, refusal } from '$lib/server/pipeline/fake-youtube';
import { actions, load } from './+page.server';

const TABLES = ['audit_log', 'moderation_actions', 'comments', 'channels', 'organizations', 'channel_allowed_handles'];
setupTestDb(TABLES);
const SECRET = 'raw provider detail';

const youtube = createFakeYoutube();
beforeEach(() => {
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	expectInformativeLogs(console.warn, console.error);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

type Role = 'member' | 'admin' | 'owner';
const roleArb = fc.constantFrom<Role[]>('member', 'admin', 'owner');
const userOf = (orgRole: Role) => ({ ...TEST_OWNER, orgRole });
const dryRunArb = fc.constantFrom('false', 'false', 'true');
const audits = () => testDb().db.select().from(auditLog).orderBy(auditLog.id).all();
const undo = (commentId: string | null, over: Partial<Parameters<typeof submit>[1]> = {}) => submit(actions.undo, { id: CLAIM_CHANNEL, fields: { commentId }, ...over });
const recover = (commentId: string, expectedIntentId: string | null, over: Partial<Parameters<typeof submit>[1]> = {}, confirmRestore: string | null = 'yes') =>
	submit(actions.recoverRestore, { id: CLAIM_CHANNEL, fields: { commentId, expectedIntentId, confirmRestore }, ...over });

async function reset(dryRun = 'false') {
	await wipeTables(TABLES);
	youtube.reset();
	// Clearing the spies would hide what earlier inputs logged from the check after the test.
	expectInformativeLogs(console.warn, console.error);
	vi.mocked(console.error).mockClear();
	mocks.env.DRY_RUN = dryRun;
	await seedOwnedChannel();
	return modelRemote(youtube, [['c1', 'rejected']]);
}
/** The claims an owner can only recover: nothing on record says what was asked for. */
const INVALID_BINDINGS = ['none', 'missing', 'system', 'other comment', 'other channel', 'dry-run'] as const;
async function seedBrokenClaim(kind: (typeof INVALID_BINDINGS)[number]): Promise<number | null> {
	await seedComment('c1', { status: 'restoring', decidedBy: 'human' });
	await seedAudit('c1', 'reject', { actor: 'system' });
	if (kind === 'none') return null;
	const restoreIntentId = kind === 'missing' ? 999_999 : await seedAudit(kind === 'other comment' ? 'c2' : 'c1', kind === 'dry-run' ? 'dry-run' : 'restore', {
		...(kind === 'system' ? { actor: 'system' } : {}), ...(kind === 'other channel' ? { channelId: 'UC2' } : {})
	});
	await testDb().db.update(comments).set({ restoreIntentId }).where(eq(comments.id, 'c1'));
	return restoreIntentId;
}
/** Every YouTube write starts from a comment bound to a recorded restore. */
function expectBoundRestore(remote: Awaited<ReturnType<typeof reset>>) {
	remote.intercept = async () => {
		const { status, restoreIntentId } = await commentRow('c1');
		expect(status).toBe('restoring');
		expect((await audits()).find(({ id }) => id === restoreIntentId)).toMatchObject({ channelId: CLAIM_CHANNEL, commentId: 'c1', action: 'restore', actor: 'user' });
	};
}

test('a restore needs a signed-in caller, a comment id, and a reversible comment of the team’s own channel', async () => {
	const requestArb = fc.oneof(
		fc.record({ why: fc.constantFrom('signed out', 'foreign channel', 'other channel', 'unknown') }),
		fc.record({ why: fc.constant('no id'), id: fc.constantFrom(null, '', '  \t') }),
		fc.record({ why: fc.constant('not reversible'), status: fc.constantFrom('deleted', 'approved', 'pending') })
	);
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('undo', 'recoverRestore'), dryRunArb, requestArb, async (name, dryRun, request) => {
			await reset(dryRun);
			const { why } = request;
			const recovering = name === 'recoverRestore';
			await seedComment('c1', { status: 'status' in request ? request.status : recovering ? 'restoring' : 'rejected', ...(why === 'other channel' ? { channelId: 'UC2' } : {}) });
			if (why === 'foreign channel') await testDb().db.update(channels).set({ orgId: 'org-2' });
			const before = await snapshot(TABLES);
			const commentId = 'id' in request ? request.id : why === 'unknown' ? 'c-unknown' : 'c1';
			const reply = submit(actions[name], { id: CLAIM_CHANNEL, user: why === 'signed out' ? null : TEST_OWNER, fields: { commentId, ...(recovering ? { confirmRestore: 'yes', expectedIntentId: '' } : {}) } });
			if ('id' in request) expect(await reply).toEqual({ status: 400, data: { error: expect.stringMatching(/comment ID/) } });
			else if (why === 'signed out') await expect(reply).rejects.toMatchObject({ status: 401 });
			// A recovery form that no longer matches its comment is out of date.
			else if (recovering && why !== 'foreign channel') expect(await reply).toEqual({ status: 409, data: { error: expect.stringMatching(/Refresh/) } });
			else await expect(reply).rejects.toMatchObject({ status: 404, body: { message: expect.stringMatching(/not found/) } });
			expect(await snapshot(TABLES)).toEqual(before);
			expect(youtube.requests).toEqual([]);
		}),
		{ numRuns: 120 }
	);
});

test('Undo publishes a held or rejected comment once and records which action it reversed', async () => {
	const pastArb = fc.array(fc.record({ action: fc.constantFrom('hold', 'reject', 'ban', 'approve', 'queue', 'delete'), createdAt: isoTimestampArb, mine: fc.boolean() }), { maxLength: 5 });
	await fc.assert(
		fc.asyncProperty(
			fc.record({ status: fc.constantFrom('held', 'rejected'), decidedBy: fc.constantFrom(...COMMENT_DECIDERS), past: pastArb, gone: fc.constantFrom(false, false, true), role: roleArb, dryRun: dryRunArb, padding: fc.constantFrom('', ' ') }),
			async ({ status, decidedBy, past, gone, role, dryRun, padding }) => {
				const remote = await reset(dryRun);
				if (gone) remote.comments.delete('c1');
				await seedComment('c1', { status, decidedBy });
				await seedComment('neighbour', { status });
				for (const { action, createdAt, mine } of past) await seedAudit(mine ? 'c1' : 'neighbour', action, { createdAt, actor: 'system' });
				const [before, neighbour, history] = [await commentRow('c1'), await commentRow('neighbour'), await audits()];
				expectBoundRestore(remote);
				const reply = await undo(`${padding}c1${padding}`, { user: userOf(role) });
				const missing = gone && dryRun === 'false';
				expect(reply).toEqual({ success: expect.stringMatching(missing ? /no longer exists/ : /^Restored/) });
				expect(await commentRow('c1')).toEqual({ ...before, status: missing ? 'deleted' : 'approved', decidedBy: 'human' });
				expect(await commentRow('neighbour')).toEqual(neighbour);
				// The latest reversible action, by time and then by order of recording.
				const undone = history.filter(({ commentId, action }) => commentId === 'c1' && ['hold', 'reject', 'ban'].includes(action))
					.toSorted((a, b) => Date.parse(a.createdAt!) - Date.parse(b.createdAt!) || a.id - b.id).at(-1);
				const after = await audits();
				expect(after).toEqual([...history, { ...after.at(-1)!, commentId: 'c1', channelId: CLAIM_CHANNEL, action: dryRun === 'true' ? 'dry-run' : 'restore', reason: `undo of ${undone?.action ?? 'moderation action'}`, actor: 'user', authorHandle: null }]);
				expect(new Date(after.at(-1)!.createdAt!).toISOString()).toBe(after.at(-1)!.createdAt);
				if (dryRun === 'true') expect(youtube.requests).toEqual([]);
				else {
					expect(remote.writes).toEqual([{ ids: ['c1'], state: 'published', ban: false }]);
					expect(youtube.requests.map(({ route, credential }) => [route, credential])).toEqual([['token', 'decrypted:grant'], ['moderation', 'Bearer access-token']]);
				}
			}
		),
		{ numRuns: 150 }
	);
});

test('a comment left mid-restore is finished by Undo only on its own recorded restore; otherwise an owner must recover it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('own restore', 'own restore', 'approve', 'reject', 'delete', 'ban', ...INVALID_BINDINGS), fc.constantFrom('undo', 'recoverRestore'), roleArb, dryRunArb, async (binding, name, role, dryRun) => {
			const remote = await reset(dryRun);
			const broken = (INVALID_BINDINGS as readonly string[]).includes(binding);
			const intent = broken ? await seedBrokenClaim(binding as (typeof INVALID_BINDINGS)[number]) : await seedClaim('c1', binding === 'own restore' ? 'restore' : binding);
			const [before, history] = [await snapshot(TABLES), await audits()];
			expectBoundRestore(remote);
			const user = userOf(role);
			// The log lists the comment as needing an owner exactly when Undo cannot finish it.
			const page = (await load({ params: { id: CLAIM_CHANNEL }, url: new URL('http://localhost/log'), locals: { user } } as never)) as unknown as { recovery: { id: string }[] };
			expect(page.recovery.map(({ id }) => id)).toEqual(broken ? ['c1'] : []);
			const reply = name === 'undo' ? undo('c1', { user }) : recover('c1', String(intent ?? ''), { user });
			const allowed = name === 'undo' ? binding === 'own restore' : broken && role === 'owner';
			if (allowed) {
				expect(await reply).toEqual({ success: expect.stringMatching(/^Restored/) });
				expect(await commentRow('c1')).toMatchObject({ status: 'approved', decidedBy: 'human', restoreIntentId: null });
				const added = (await audits()).slice(history.length);
				// Undo resumes the recorded request; a recovery records its own.
				const reason = name === 'undo' ? 'undo of moderation action' : expect.stringMatching(/owner requested/);
				expect(added).toEqual(name === 'undo' && dryRun === 'false' ? [] : [expect.objectContaining({ commentId: 'c1', action: dryRun === 'true' ? 'dry-run' : 'restore', actor: 'user', reason })]);
				expect((await audits()).slice(0, history.length)).toEqual(history);
				expect(remote.writes).toHaveLength(dryRun === 'true' ? 0 : 1);
			} else {
				if (name === 'undo') await expect(reply).rejects.toMatchObject({ status: 409, body: { message: expect.stringMatching(/different or invalid pending action/) } });
				else if (role !== 'owner') await expect(reply).rejects.toMatchObject({ status: 403 });
				else expect(await reply).toEqual({ status: 409, data: { error: expect.stringMatching(/verified pending action.*Refresh/) } });
				expect(await snapshot(TABLES)).toEqual(before);
				expect(youtube.requests).toEqual([]);
			}
		}),
		{ numRuns: 200 }
	);
});

test('a recovery must be confirmed and name the binding its owner saw', async () => {
	const formArb = fc.oneof(
		fc.record({ confirm: fc.constantFrom('', 'no', 'on', null), status: fc.constant(400) }),
		fc.record({ expected: fc.constantFrom('abc', '0', '-1', '1.5', '1 ', '01', '99999999999999999999', null), status: fc.constant(400) }),
		fc.record({ stale: fc.constant(true), status: fc.constant(409) })
	);
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...INVALID_BINDINGS), dryRunArb, formArb, async (binding, dryRun, form) => {
			await reset(dryRun);
			const intent = await seedBrokenClaim(binding);
			const before = await snapshot(TABLES);
			const seen = 'stale' in form ? (intent === null ? '7' : '') : 'expected' in form ? form.expected : String(intent ?? '');
			const reply = await recover('c1', seen, {}, 'confirm' in form ? form.confirm : 'yes');
			expect(reply).toEqual({ status: form.status, data: { error: expect.stringMatching('confirm' in form ? /Confirm/ : /Refresh/) } });
			expect(await snapshot(TABLES)).toEqual(before);
			expect(youtube.requests).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('a reserved comment is left alone', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('undo', 'recoverRestore'), fc.constantFrom({ humanDispatchToken: 'owner' }, { humanDispatchState: 'uncertain' }), dryRunArb, async (name, reservation, dryRun) => {
			await reset(dryRun);
			await seedComment('c1', { status: name === 'undo' ? 'rejected' : 'restoring', ...reservation });
			const before = await snapshot(TABLES);
			if (name === 'undo') await expect(undo('c1')).rejects.toMatchObject({ status: 409, body: { message: expect.stringMatching(/in progress/) } });
			else expect(await recover('c1', '')).toEqual({ status: 409, data: { error: expect.stringMatching(/in progress/) } });
			expect(await snapshot(TABLES)).toEqual(before);
			expect(youtube.requests).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('of any number of simultaneous restores exactly one is recorded and sent', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('undo', 'recoverRestore'), fc.integer({ min: 2, max: 4 }), async (name, clicks) => {
			const remote = await reset();
			await seedComment('c1', { status: name === 'undo' ? 'rejected' : 'restoring' });
			const outcomes = await Promise.allSettled(Array.from({ length: clicks }, () => (name === 'undo' ? undo('c1') : recover('c1', ''))));
			const statuses = outcomes.map((outcome) => (outcome.status === 'rejected' ? outcome.reason.status : (outcome.value.status ?? 200)));
			expect(statuses.filter((status) => status === 200)).toHaveLength(1);
			for (const outcome of outcomes) if (outcome.status === 'rejected') expect(outcome.reason.body.message).toMatch(/not found/);
			// The losers find the comment already taken: gone from Undo's reach, or out of date on a recovery form.
			expect(statuses.filter((status) => status === (name === 'undo' ? 404 : 409))).toHaveLength(clicks - 1);
			expect(await audits()).toHaveLength(1);
			expect(remote.writes).toHaveLength(1);
		}),
		{ numRuns: 100 }
	);
});

/** Whether the request stays recorded, and how the caller learns about it. */
const FAULTS = {
	'channel paused': { reached: false, says: null },
	'refresh fails': { reached: false, says: null },
	'write refused': { reached: false, says: null },
	'outcome unknown': { reached: true, says: /paused/ },
	'save fails': { reached: true, says: /automatically/ },
	'channel paused during the write': { reached: true, says: /automatically/ }
} as const;

test('a failed restore gives a fresh claim back only when YouTube certainly did not apply it, and never forgets one an owner recovered', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom('fresh undo', 'resumed undo', 'recovery'), fc.constantFrom(...(Object.keys(FAULTS) as (keyof typeof FAULTS)[])), fc.constantFrom('held', 'rejected'), fc.constantFrom(...COMMENT_DECIDERS),
			async (kind, fault, status, decidedBy) => {
				const remote = await reset();
				if (kind === 'fresh undo') await seedComment('c1', { status, decidedBy });
				else if (kind === 'resumed undo') await seedClaim('c1', 'restore');
				else await seedBrokenClaim('none');
				const [before, history] = [await commentRow('c1'), await audits()];
				const pause = () => testDb().db.update(channels).set({ active: 0 });
				if (fault === 'channel paused') await pause();
				if (fault === 'refresh fails') youtube.handlers.token = () => refusal(403, SECRET);
				if (fault === 'write refused') remote.intercept = async () => refusal(403, SECRET);
				if (fault === 'outcome unknown') remote.intercept = async () => { throw new Error(SECRET); };
				if (fault === 'channel paused during the write') remote.intercept = async () => void (await pause());
				if (fault === 'save fails') await testDb().client.execute(`CREATE TRIGGER fail_save BEFORE UPDATE ON comments WHEN NEW.status = 'approved' BEGIN SELECT RAISE(ABORT, 'save failed'); END`);
				const { reached, says } = FAULTS[fault];
				const failures = () => vi.mocked(console.error).mock.calls;
				try {
					const reply = kind === 'recovery' ? recover('c1', '') : undo('c1');
					if (!reached && kind !== 'recovery') await expect(reply).rejects.toThrow();
					else {
						const settled = await reply;
						expect(settled).toEqual({ status: 500, data: { error: expect.stringMatching(says ?? 'will retry on the next moderation run') } });
						expect(JSON.stringify(settled)).not.toContain(SECRET);
						expect(failures()).toContainEqual([expect.any(String), 'c1', expect.any(Error)]);
					}
				} finally {
					await testDb().client.execute('DROP TRIGGER IF EXISTS fail_save');
				}
				expect(remote.writes).toHaveLength(fault === 'channel paused' || fault === 'refresh fails' ? 0 : 1);
				if (!reached && kind === 'fresh undo') {
					expect(await commentRow('c1')).toEqual(before);
					expect(await audits()).toEqual(history);
				} else {
					const row = await commentRow('c1');
					expect(row).toMatchObject({ status: 'restoring', humanDispatchState: fault === 'outcome unknown' ? 'uncertain' : null });
					expect((await audits()).find(({ id }) => id === row.restoreIntentId)).toMatchObject({ commentId: 'c1', action: 'restore', actor: 'user' });
				}
				// Once the fault is over the next run finishes whatever is still recorded and may be repeated.
				remote.intercept = async () => {};
				await testDb().db.update(channels).set({ active: 1 });
				await runEnforcement(CLAIM_CHANNEL, 'access-token', undefined, null, 0);
				const unfinished = !reached && kind === 'fresh undo' ? status : fault === 'outcome unknown' ? 'restoring' : 'approved';
				expect((await commentRow('c1')).status).toBe(unfinished);
			}
		),
		{ numRuns: 150 }
	);
});

test('a restore overtaken by a newer decision neither writes over it nor releases it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('replaced before the write', 'reserved before the write', 'refused after replacement'), async (race) => {
			const remote = await reset();
			await seedComment('c1', { status: 'rejected' });
			let newer: Partial<typeof comments.$inferInsert> = {};
			const overtake = async () => {
				newer = race === 'reserved before the write' ? { humanDispatchToken: 'other', humanDispatchState: 'in_flight' } : { restoreIntentId: await seedAudit('c1', 'reject') };
				await testDb().db.update(comments).set(newer).where(eq(comments.id, 'c1'));
			};
			if (race === 'refused after replacement') remote.intercept = async () => { await overtake(); return refusal(403, SECRET); };
			else youtube.handlers.token = async () => { await overtake(); return { access_token: 'access-token' }; };
			if (race === 'refused after replacement') await expect(undo('c1')).rejects.toThrow();
			else expect(await undo('c1')).toEqual({ status: 409, data: { error: expect.stringMatching(/in progress/) } });
			expect(await commentRow('c1')).toMatchObject({ status: 'restoring', ...newer });
			expect(await audits()).toHaveLength(race === 'reserved before the write' ? 1 : 2);
			expect(remote.accepted).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('a restore that cannot be recorded whole changes nothing, and a recovery then says to check the log', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('undo', 'recoverRestore'), fc.constantFrom(...COMMENT_DECIDERS), async (kind, decidedBy) => {
			await reset();
			await seedComment('c1', { status: kind === 'undo' ? 'rejected' : 'restoring', decidedBy });
			const before = await snapshot(TABLES);
			await testDb().client.execute(`CREATE TRIGGER fail_binding BEFORE UPDATE OF restore_intent_id ON comments WHEN NEW.restore_intent_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'binding failed'); END`);
			try {
				if (kind === 'undo') await expect(undo('c1')).rejects.toThrow();
				else expect(await recover('c1', '')).toEqual({ status: 500, data: { error: expect.stringMatching(/check whether a restore request was recorded/) } });
			} finally {
				await testDb().client.execute('DROP TRIGGER fail_binding');
			}
			expect(await snapshot(TABLES)).toEqual(before);
			expect(youtube.requests).toEqual([]);
			expect(vi.mocked(console.error).mock.calls).toEqual(kind === 'undo' ? [] : [[expect.any(String), CLAIM_CHANNEL, expect.any(Error)]]);
		})
	);
});

test('erasing handles clears every one stored for this channel, and nothing else, or nothing at all when it fails', async () => {
	const storedArb = fc.array(fc.record({ handle: fc.option(idArb, { nil: null }), channelId: fc.constantFrom(CLAIM_CHANNEL, 'UC2') }), { maxLength: 5 });
	await fc.assert(
		fc.asyncProperty(storedArb, storedArb, fc.constantFrom('member', 'admin', 'owner', 'signed out', 'foreign', 'fails'), async (logged, staged, caller) => {
			await reset();
			for (const { handle, channelId } of logged) await seedAudit('c1', 'reject', { channelId, authorHandle: handle });
			for (const [index, { handle, channelId }] of staged.entries()) await testDb().db.insert(moderationActions).values({ commentId: `a${index}`, channelId, action: 'ban', reason: 'rule', state: 'completed', authorHandle: handle });
			if (caller === 'foreign') await testDb().db.update(channels).set({ orgId: 'org-2' });
			const before = await snapshot(TABLES);
			const erased = Object.fromEntries(Object.entries(before).map(([table, rows]) => [table, rows.map((row) => ('author_handle' in row && row.channel_id === CLAIM_CHANNEL ? { ...row, author_handle: null } : row))]));
			const failing = caller === 'fails' && staged.some(({ handle, channelId }) => handle !== null && channelId === CLAIM_CHANNEL);
			if (failing) await testDb().client.execute(`CREATE TRIGGER fail_erase BEFORE UPDATE ON moderation_actions BEGIN SELECT RAISE(ABORT, 'erase failed'); END`);
			const role = caller === 'member' || caller === 'admin' ? caller : 'owner';
			const reply = submit(actions.eraseHandles, { id: CLAIM_CHANNEL, user: caller === 'signed out' ? null : userOf(role) });
			try {
				if (caller === 'signed out' || caller === 'foreign') await expect(reply).rejects.toMatchObject({ status: caller === 'foreign' ? 404 : 401 });
				else if (failing) await expect(reply).rejects.toThrow();
				else expect(await reply).toEqual({ success: expect.stringMatching(/erased/) });
			} finally {
				await testDb().client.execute('DROP TRIGGER IF EXISTS fail_erase');
			}
			expect(await snapshot(TABLES)).toEqual(caller === 'signed out' || caller === 'foreign' || failing ? before : erased);
		})
	);
});
