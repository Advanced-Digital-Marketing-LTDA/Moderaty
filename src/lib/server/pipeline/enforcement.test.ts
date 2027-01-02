import { eq, inArray } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

const topUp = vi.hoisted(() => vi.fn());
vi.mock('$env/dynamic/private', () => ({ env: { DRY_RUN: 'false' } }));
vi.mock('$lib/server/billing/autotopup', () => ({ maybeTriggerAutoTopUp: topUp }));

import { auditLog, channels, comments, moderationActions, organizations } from '$lib/server/db/schema';
import { DeadlineExceededError } from '$lib/server/http';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { createFakeYoutube, modelRemote, refusal, type RemoteState } from './fake-youtube';
import { ChannelDeactivatedError, runEnforcement } from './enforcement';

const TABLES = ['audit_log', 'moderation_actions', 'comments', 'channels', 'channel_allowed_handles', 'youtube_quota_usage', 'organizations'];
setupTestDb(TABLES);

const youtube = createFakeYoutube();
beforeEach(() => {
	youtube.reset();
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

type Verb = 'hold' | 'reject' | 'ban' | 'delete';
type Status = 'pending' | 'held' | 'approved' | 'rejected' | 'deleted' | 'restoring';
type State = 'pending' | 'dispatched' | 'cancelling' | 'completed' | 'superseded' | 'failed';
interface Row { verb: Verb; status: Status; state: State; claimed: boolean; remote: RemoteState }

const OUTCOME: Record<Verb, RemoteState> = { hold: 'heldForReview', reject: 'rejected', ban: 'rejected', delete: 'deleted' };
/** The comment status each verdict leaves while its action is still to be applied. */
const STAGED: Record<Verb, Status[]> = { hold: ['pending', 'held'], reject: ['rejected'], ban: ['rejected'], delete: ['deleted'] };
/** What YouTube must show for a comment whose fate is decided. */
const DECIDED: Partial<Record<Status, RemoteState>> = { approved: 'published', rejected: 'rejected', deleted: 'deleted' };
const EXPECTED = { userId: 'user', refreshTokenEnc: 'grant' };
const TERMINAL = ['completed', 'superseded', 'failed'];
const verbArb = fc.constantFrom<Verb>('hold', 'reject', 'ban', 'delete');
/** An action as a scan stages it, or as a crash after dispatch leaves it. */
const stagedRowArb: fc.Arbitrary<Row> = fc
	.record({ verb: verbArb, state: fc.constantFrom<State>('pending', 'dispatched'), pick: fc.nat() })
	.map(({ verb, state, pick }) => ({ verb, state, status: STAGED[verb][pick % STAGED[verb].length], claimed: false, remote: 'published' }));
const settledRowArb: fc.Arbitrary<Row> = fc
	.record({ verb: verbArb, state: fc.constantFrom<State>('completed', 'superseded', 'failed') })
	.map(({ verb, state }) => ({ verb, state, status: STAGED[verb][0], claimed: false, remote: 'published' }));

const idOf = (index: number) => `c${String(index).padStart(3, '0')}`;
const acted = (result: { acted: number }) => result.acted;
const enforce = () => runEnforcement('UC1', 'token', undefined, null, 0, EXPECTED);

async function arrange(rows: Row[]) {
	await wipeTables(TABLES);
	youtube.reset();
	const db = testDb().db;
	await db.insert(organizations).values({ id: 'org', name: 'Org' });
	await db.insert(channels).values({ id: 'UC1', orgId: 'org', title: 'Channel', ...EXPECTED });
	const ids = rows.map((_, index) => idOf(index));
	for (const [index, row] of rows.entries()) {
		await db.insert(comments).values({ id: ids[index], channelId: 'UC1', text: 'words', publishedAt: '2026-01-01T00:00:00.000Z', status: row.status, decidedBy: 'ai', humanDispatchToken: row.claimed ? 'owner' : null, humanDispatchState: row.claimed ? 'uncertain' : null });
		await db.insert(moderationActions).values({ commentId: ids[index], channelId: 'UC1', action: row.verb, reason: `reason ${index}`, authorHandle: index % 2 ? 'a.handle' : null, state: row.state });
	}
	return modelRemote(youtube, rows.map((row, index) => [ids[index], row.remote]));
}
async function stored() {
	const db = testDb().db;
	return {
		actions: new Map((await db.select().from(moderationActions).all()).map((row) => [row.commentId, row])),
		comments: new Map((await db.select().from(comments).all()).map((row) => [row.id, row])),
		audits: await db.select().from(auditLog).all()
	};
}
const auditOf = (row: Row, index: number) => expect.objectContaining({ channelId: 'UC1', commentId: idOf(index), action: row.verb, reason: `reason ${index}`, actor: 'system', authorHandle: index % 2 ? 'a.handle' : null });
const byComment = <T extends { commentId: string }>(rows: T[]) => [...rows].sort((a, b) => a.commentId.localeCompare(b.commentId));

test('a run applies every outstanding action once, in batches YouTube accepts, audits each and writes nothing the next time', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.oneof({ weight: 4, arbitrary: stagedRowArb }, settledRowArb), { minLength: 1, maxLength: 120, size: 'max' }), async (rows) => {
			const remote = await arrange(rows);
			const live = rows.map((row, index) => ({ row, index })).filter(({ row }) => !TERMINAL.includes(row.state));
			const unrecorded: string[] = [];
			remote.intercept = async (write) => {
				const { actions } = await stored();
				unrecorded.push(...write.ids.filter((id) => actions.get(id)!.state !== 'dispatched' || !actions.get(id)!.lastAttemptAt));
			};
			await expect(enforce()).resolves.toEqual({ acted: live.length, outOfCredits: false, replyActionFailures: 0 });
			expect(remote.writes.every((write) => write.ids.length <= 50)).toBe(true);
			// The attempt is on record before each request leaves.
			expect(unrecorded).toEqual([]);
			expect(remote.writes.flatMap((write) => write.ids).sort()).toEqual(live.map(({ index }) => idOf(index)));
			for (const [index, row] of rows.entries()) {
				const isLive = !TERMINAL.includes(row.state);
				expect(remote.comments.get(idOf(index))).toEqual({ state: isLive ? OUTCOME[row.verb] : 'published', banned: isLive && row.verb === 'ban' });
			}
			const after = await stored();
			expect(rows.map((_, index) => after.actions.get(idOf(index))!.state)).toEqual(rows.map((row) => (TERMINAL.includes(row.state) ? row.state : 'completed')));
			expect(byComment(after.audits)).toEqual(live.map(({ row, index }) => auditOf(row, index)));
			const writes = remote.writes.length;
			await expect(enforce().then(acted)).resolves.toBe(0);
			expect(remote.writes).toHaveLength(writes);
			expect((await stored()).audits).toHaveLength(live.length);
		}),
		{ numRuns: 100 }
	);
});

test('whatever was decided while an action was outstanding, or lands during its write, is what YouTube ends up showing', async () => {
	const rowArb: fc.Arbitrary<Row & { later: Status | null }> = fc
		.record({
			verb: verbArb,
			status: fc.constantFrom<Status>('pending', 'held', 'approved', 'rejected', 'deleted', 'restoring'),
			state: fc.constantFrom<State>('pending', 'dispatched', 'cancelling'),
			claimed: fc.oneof({ weight: 6, arbitrary: fc.constant(false) }, fc.constant(true)),
			landed: fc.boolean(),
			later: fc.option(fc.constantFrom<Status>('approved', 'rejected', 'restoring', 'pending'), { nil: null })
		})
		.map(({ landed, ...row }) => {
			const decided = DECIDED[row.status] ?? 'published';
			// A dispatched or cancelled write may already be live; a pending one never left.
			return { ...row, remote: landed && row.state !== 'pending' ? OUTCOME[row.verb] : decided };
		});
	await fc.assert(
		fc.asyncProperty(fc.array(rowArb, { minLength: 1, maxLength: 5 }), async (rows) => {
			const remote = await arrange(rows);
			const later = new Map(rows.map((row, index) => [idOf(index), row.later]));
			remote.intercept = async (write) => {
				for (const id of write.ids) {
					const status = later.get(id);
					if (!status) continue;
					later.set(id, null);
					// Nobody can decide on a comment YouTube no longer has.
					if (remote.comments.get(id)!.state === 'deleted') continue;
					// Another decision commits, and writes YouTube itself, while ours is in flight.
					await testDb().db.update(comments).set({ status }).where(eq(comments.id, id));
					const shown = DECIDED[status];
					if (shown) remote.comments.set(id, { state: shown, banned: false });
				}
			};
			const before = await stored();
			for (let run = 0; run < 4; run++) await enforce();
			const after = await stored();
			const written = new Set(remote.writes.flatMap((write) => write.ids));
			for (const [index, row] of rows.entries()) {
				const id = idOf(index);
				const action = after.actions.get(id)!;
				const status = after.comments.get(id)!.status as Status;
				if (row.claimed || row.status === 'restoring') {
					expect(written.has(id)).toBe(false);
					expect(action).toEqual(before.actions.get(id));
				} else if (status === 'restoring') {
					// The owner's click is mid-flight: the row waits for it.
					expect(TERMINAL).not.toContain(action.state);
				} else {
					expect(TERMINAL).toContain(action.state);
					const shown = DECIDED[status];
					if (shown && (written.has(id) || row.state !== 'pending')) expect(remote.comments.get(id)!.state).toBe(shown);
					// A decided comment whose staged hold never left is not held after the fact.
					if (row.verb === 'hold' && row.state === 'pending' && DECIDED[row.status]) expect(written.has(id)).toBe(false);
				}
			}
			const completed = [...after.actions.values()].filter((action) => action.state === 'completed').map((action) => action.commentId);
			expect(after.audits.map((entry) => entry.commentId).sort()).toEqual(completed.sort());
		}),
		{ numRuns: 150 }
	);
});

test('a comment already gone from YouTube never blocks the rest, and is recorded as deleted when a decision expected it to exist', async () => {
	const cancelledArb = fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, fc.constantFrom<Status>('approved', 'rejected', 'restoring'));
	const rowArb = fc
		.record({ row: stagedRowArb, gone: fc.boolean(), cancelledOnto: cancelledArb })
		.map(({ row, gone, cancelledOnto }): Row & { gone: boolean } => ({ ...row, ...(cancelledOnto ? { state: 'cancelling' as const, status: cancelledOnto } : {}), gone, remote: gone ? 'deleted' : 'published' }));
	await fc.assert(
		fc.asyncProperty(fc.array(rowArb, { minLength: 2, maxLength: 8 }), async (rows) => {
			const remote = await arrange(rows);
			vi.mocked(console.warn).mockClear();
			const result = await enforce();
			const reported = vi.mocked(console.warn).mock.calls.join();
			const after = await stored();
			for (const [index, row] of rows.entries()) {
				const id = idOf(index);
				const action = after.actions.get(id)!;
				const status = after.comments.get(id)!.status;
				if (row.status === 'restoring') {
					expect([action.state, status]).toEqual(['cancelling', 'restoring']);
					continue;
				}
				// A delete finds what it wanted; anything else reports the comment it could not find.
				if (row.gone && (row.state === 'cancelling' || row.verb !== 'delete')) expect(reported).toContain(id);
				if (row.state === 'cancelling') {
					expect(action.state).toBe('superseded');
					expect(status).toBe(row.gone ? 'deleted' : row.status);
				} else {
					expect(action.state).toBe('completed');
					if (!row.gone) expect(remote.comments.get(id)!.state).toBe(OUTCOME[row.verb]);
				}
			}
			expect(result.acted).toBe(rows.filter((row) => row.state !== 'cancelling' && (!row.gone || row.verb === 'delete')).length);
			const writes = remote.writes.length;
			await enforce();
			expect(remote.writes).toHaveLength(writes);
		}),
		{ numRuns: 100 }
	);
});

test('a decision that lands during a write keeps its action open, and a raced hold is corrected at once', async () => {
	const laterArb = fc.oneof({ weight: 2, arbitrary: fc.constant(null) }, fc.constantFrom<Status>('approved', 'restoring'));
	await fc.assert(
		// With a missing comment in the batch, YouTube refuses it whole and each comment is written alone.
		fc.asyncProperty(fc.constantFrom<Verb>('hold', 'reject'), fc.array(laterArb, { minLength: 1, maxLength: 5 }), fc.boolean(), async (verb, laters, oneMissing) => {
			const row: Row = { verb, status: STAGED[verb][0], state: 'pending', claimed: false, remote: 'published' };
			const remote = await arrange([...laters.map(() => row), ...(oneMissing ? [{ ...row, remote: 'deleted' as const }] : [])]);
			const due = new Map(laters.map((later, index) => [idOf(index), later]));
			remote.intercept = async (write) => {
				if (!(oneMissing && write.ids.length > 1)) {
					for (const id of write.ids) {
						const later = due.get(id);
						due.delete(id);
						if (later) await testDb().db.update(comments).set({ status: later }).where(eq(comments.id, id));
					}
				}
			};

			const result = await enforce();

			expect(result.acted).toBe(laters.filter((later) => later === null).length);
			const after = await stored();
			for (const [index, later] of laters.entries()) {
				const id = idOf(index);
				const state = after.actions.get(id)!.state;
				if (later === null) expect(state).toBe('completed');
				else if (verb === 'hold') {
					expect(state).toBe(later === 'approved' ? 'cancelling' : 'dispatched');
					if (later === 'approved') expect(remote.comments.get(id)!.state).toBe('published');
				} else expect(state).toBe('cancelling');
			}
		}),
		{ numRuns: 100 }
	);
});

test('a correction that fails, or that the owner overtakes, stays open without stopping the others; running out of time stops the run', async () => {
	const faultArb = fc.constantFrom('none', 'refused', 'overtaken');
	await fc.assert(
		fc.asyncProperty(fc.array(fc.record({ fault: faultArb, status: fc.constantFrom<Status>('approved', 'rejected') }), { minLength: 1, maxLength: 5 }), fc.array(stagedRowArb, { maxLength: 3 }), fc.integer({ min: 1, max: 4_000 }), async (corrections, staged, tooLittle) => {
			const rows = [...corrections.map(({ fault, status }): Row => ({ verb: 'hold', status, state: 'cancelling', claimed: false, remote: fault === 'overtaken' ? 'deleted' : 'heldForReview' })), ...staged];
			const remote = await arrange(rows);
			// A corrective write needs 5 seconds; with less left the run ends before any request.
			await expect(runEnforcement('UC1', 'token', Date.now() + tooLittle, null, 0, EXPECTED)).rejects.toBeInstanceOf(DeadlineExceededError);
			expect(remote.writes).toEqual([]);
			const faultOf = (id: string) => corrections[Number(id.slice(1))]?.fault;
			remote.intercept = async ({ ids: [id] }) => {
				if (faultOf(id) === 'refused') return refusal(400, 'processingFailure');
				if (faultOf(id) === 'overtaken') await testDb().db.update(comments).set({ status: 'restoring' }).where(eq(comments.id, id));
			};
			vi.mocked(console.warn).mockClear();

			await expect(enforce().then(acted)).resolves.toBe(staged.length);

			const after = await stored();
			const reported = vi.mocked(console.warn).mock.calls.filter(([message]) => String(message).startsWith('remote convergence failed')).map(([, id]) => id);
			expect(reported).toEqual(rows.flatMap((_, index) => (faultOf(idOf(index)) === 'refused' ? [idOf(index)] : [])));
			for (const [index, { fault, status }] of corrections.entries()) {
				expect(after.actions.get(idOf(index))!.state).toBe(fault === 'none' ? 'superseded' : 'cancelling');
				expect(after.comments.get(idOf(index))!.status).toBe(fault === 'overtaken' ? 'restoring' : status);
			}
			remote.intercept = async () => {};
			await enforce();
			const settled = await stored();
			for (const [index, { fault, status }] of corrections.entries()) {
				if (fault === 'overtaken') continue;
				expect(settled.actions.get(idOf(index))!.state).toBe('superseded');
				expect(remote.comments.get(idOf(index))!.state).toBe(DECIDED[status]);
			}
		}),
		{ numRuns: 100 }
	);
});

test('a refused or failed write stops the run, keeps what succeeded and leaves the rest to a later run', async () => {
	const faultArb = fc.constantFrom<[number, string]>([401, 'authError'], [403, 'quotaExceeded'], [403, 'forbidden'], [429, 'rateLimitExceeded'], [500, 'backendError']);
	await fc.assert(
		fc.asyncProperty(fc.array(stagedRowArb, { minLength: 1, maxLength: 7 }), fc.nat(3), faultArb, async (rows, failFrom, [status, reason]) => {
			const remote = await arrange(rows);
			let broken = true;
			remote.intercept = async (_, index) => (broken && index >= failFrom ? refusal(status, reason) : undefined);
			const failed = await enforce().then(() => false, () => true);
			expect(failed).toBe(remote.writes.length > failFrom);
			const succeeded = new Set(remote.accepted.flatMap((write) => write.ids));
			const middle = await stored();
			for (const [index, row] of rows.entries()) {
				const id = idOf(index);
				expect(middle.actions.get(id)!.state).toEqual(succeeded.has(id) ? 'completed' : expect.stringMatching(/^(pending|dispatched)$/));
				if (!succeeded.has(id)) expect(remote.comments.get(id)!.state).toBe(row.remote);
			}
			expect(middle.audits.map((entry) => entry.commentId).sort()).toEqual([...succeeded].sort());

			broken = false;
			await enforce();
			expect(remote.accepted.flatMap((write) => write.ids).sort()).toEqual(rows.map((_, index) => idOf(index)));
			const after = await stored();
			expect(byComment(after.audits)).toEqual(rows.map(auditOf));
			expect([...after.actions.values()].every((action) => action.state === 'completed')).toBe(true);
		}),
		{ numRuns: 100 }
	);
});

test('a channel paused, reconnected, taken over or removed takes no further YouTube write', async () => {
	// A deleted channel takes its rows with it, so only the other changes can be seen after a write: removal comes first.
	const changeArb = fc.oneof(
		{ weight: 3, arbitrary: fc.tuple(fc.constantFrom<Partial<typeof channels.$inferInsert>>({ active: 0 }, { userId: 'someone-else' }, { refreshTokenEnc: 'new-grant' }), fc.integer({ min: -1, max: 3 })) },
		{ weight: 1, arbitrary: fc.constant([null, -1] as const) }
	);
	const rowArb = fc.record({ row: stagedRowArb, cancelled: fc.boolean() }).map(({ row, cancelled }): Row => (cancelled ? { ...row, state: 'cancelling', status: 'approved' } : row));
	await fc.assert(
		fc.asyncProperty(fc.array(rowArb, { minLength: 1, maxLength: 6 }), changeArb, async (rows, [change, at]) => {
			const remote = await arrange(rows);
			const apply = async () => {
				const where = eq(channels.id, 'UC1');
				if (change) await testDb().db.update(channels).set(change).where(where);
				else await testDb().db.delete(channels).where(where);
			};
			if (at === -1) await apply();
			remote.intercept = async (_, index) => {
				if (index === at) await apply();
			};
			const failure = await enforce().catch((error: unknown) => error);
			if (at === -1) {
				expect(failure).toBeInstanceOf(ChannelDeactivatedError);
				expect(remote.writes).toEqual([]);
			} else if (remote.writes.length > at) {
				expect(failure).toBeInstanceOf(ChannelDeactivatedError);
				expect(remote.writes).toHaveLength(at + 1);
				const earlier = new Set(remote.writes.slice(0, at).flatMap((write) => write.ids));
				const audited = (await stored()).audits.map((entry) => entry.commentId);
				expect(audited.every((id) => earlier.has(id))).toBe(true);
			}
		}),
		{ numRuns: 100 }
	);
});

test('an action another worker claims or settles first is neither written, completed nor audited', async () => {
	const holdArb = fc.constantFrom<Row>({ verb: 'hold', status: 'pending', state: 'pending', claimed: false, remote: 'published' });
	await fc.assert(
		fc.asyncProperty(fc.array(fc.record({ row: holdArb, taken: fc.boolean() }), { minLength: 1, maxLength: 6 }), fc.boolean(), async (entries, duringWrite) => {
			const remote = await arrange(entries.map((entry) => entry.row));
			const taken = entries.flatMap((entry, index) => (entry.taken ? [idOf(index)] : []));
			const state = duringWrite ? 'superseded' : 'dispatched';
			const take = () => testDb().db.update(moderationActions).set({ state }).where(inArray(moderationActions.commentId, taken));
			if (duringWrite) remote.intercept = async () => void (await take());
			else {
				const transaction = testDb().db.transaction.bind(testDb().db);
				// The run has read its pending rows and is about to claim them.
				vi.spyOn(testDb().db, 'transaction').mockImplementationOnce(async (work) => {
					await take();
					return transaction(work);
				});
			}
			const result = await enforce();
			vi.restoreAllMocks();
			vi.stubGlobal('fetch', youtube.fetch);
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			const free = entries.length - taken.length;
			expect(result.acted).toBe(free);
			const after = await stored();
			for (const [index, entry] of entries.entries()) expect(after.actions.get(idOf(index))!.state).toBe(entry.taken ? state : 'completed');
			expect(after.audits).toHaveLength(free);
			if (!duringWrite) expect(remote.writes.flatMap((write) => write.ids).filter((id) => taken.includes(id))).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('a hold is not dropped when its comment returns to review before the drop commits', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom<Status>('approved', 'rejected', 'deleted'), fc.constantFrom<Status>('pending', 'held'), async (decided, back) => {
			await arrange([{ verb: 'hold', status: decided, state: 'pending', claimed: false, remote: 'published' }]);
			const transaction = testDb().db.transaction.bind(testDb().db);
			const spy = vi.spyOn(testDb().db, 'transaction');
			// Claim and dispatch commit first; the third transaction is the one that drops the hold.
			spy.mockImplementationOnce(transaction).mockImplementationOnce(transaction).mockImplementationOnce(async (work) => {
				await testDb().db.update(comments).set({ status: back });
				return transaction(work);
			});
			await enforce();
			spy.mockRestore();
			expect((await stored()).actions.get(idOf(0))!.state).toBe('dispatched');
			await expect(enforce().then(acted)).resolves.toBe(1);
		}),
		{ numRuns: 100 }
	);
});

test('an unknown stored action stops the run by name before anything is written', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z]{1,12}$/).filter((word) => !(word in OUTCOME)), fc.array(stagedRowArb, { maxLength: 3 }), async (word, rows) => {
			const remote = await arrange([...rows, { verb: word as Verb, status: 'pending', state: 'pending', claimed: false, remote: 'published' }]);
			await expect(enforce()).rejects.toThrow(`invalid: ${word}`);
			expect(remote.writes).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('each run for an organization offers it one automatic top-up, whose failure never fails the run', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(null, 'org'), fc.nat(3), fc.boolean(), fc.array(stagedRowArb, { maxLength: 3 }), async (org, deferred, fails, rows) => {
			await arrange(rows);
			topUp.mockReset().mockImplementation(async () => {
				if (fails) throw new Error('card declined');
			});
			await expect(runEnforcement('UC1', 'token', undefined, org, deferred, EXPECTED)).resolves.toEqual({ acted: rows.length, outOfCredits: deferred > 0, replyActionFailures: 0 });
			expect(topUp.mock.calls).toEqual(org ? [[org]] : []);
		}),
		{ numRuns: 100 }
	);
});
