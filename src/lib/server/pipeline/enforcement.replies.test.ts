import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

const mocks = vi.hoisted(() => ({
	scoreComment: vi.fn(async () => ({ score: 0.1, scores: {} })),
	detectJailbreak: vi.fn(async () => ({ flagged: false, confidence: 0.1 }))
}));
// Only the network and the model calls are faked. Enforcement, staging, the credit ledger and the database are real.
vi.mock('$env/dynamic/private', () => ({
	env: { DRY_RUN: 'false', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '', OPENAI_API_KEY: 'key', GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' }
}));
vi.mock('$lib/server/moderation', () => ({ scoreComment: mocks.scoreComment, serializeScores: () => '{}' }));
vi.mock('$lib/server/jailbreak', () => ({ detectJailbreak: mocks.detectJailbreak }));
vi.mock('$lib/server/crypto', () => ({ decrypt: () => 'refresh-token' }));

import { TEST_OWNER, countDbStatements, postForm, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channelAllowedHandles, channels, comments, moderationActions, organizations, youtubeQuotaUsage } from '$lib/server/db/schema';
import { DeadlineExceededError } from '$lib/server/http';
import { QUOTA_REASONS, REPLY_DELETE_CAP_PER_TICK, pacificDay } from '$lib/server/quota';
import { actions as queueActions } from '../../../routes/(app)/channels/[id]/queue/+page.server';
import { runEnforcement } from './enforcement';
import { createFakeYoutube, listPage, modelRemote, refusal, thread } from './fake-youtube';
import { runChannel } from './run';

const TABLES = ['channels', 'comments', 'organizations', 'credit_transactions', 'stripe_subscription_periods', 'audit_log', 'moderation_actions', 'rules', 'channel_allowed_handles', 'youtube_quota_usage'];
setupTestDb(TABLES);

const youtube = createFakeYoutube();
beforeEach(() => {
	youtube.reset();
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const SINCE = '2026-01-01T00:00:00.000Z';
type Verb = 'hold' | 'reject' | 'ban' | 'delete';
type State = 'pending' | 'dispatched' | 'failed';
interface Row { verb: Verb; reply: boolean; state: State }
const STATUS: Record<Verb, 'pending' | 'rejected' | 'deleted'> = { hold: 'pending', reject: 'rejected', ban: 'rejected', delete: 'deleted' };
const verbArb = fc.constantFrom<Verb>('hold', 'reject', 'ban', 'delete');
const rowArb: fc.Arbitrary<Row> = fc.record({ verb: verbArb, reply: fc.boolean(), state: fc.constantFrom<State>('pending', 'dispatched') });
const rowsArb = fc.array(rowArb, { minLength: 1, maxLength: 8 });
/** The same rows with the first a reply. */
const withReply = (rows: Row[]) => rows.map((row, index) => (index === 0 ? { ...row, reply: true } : row));
const idOf = (index: number) => `c${String(index).padStart(2, '0')}`;
const enforce = () => runEnforcement('UC1', 'token', undefined, null, 0);

async function arrange(rows: Row[], channel: Partial<typeof channels.$inferInsert> = {}) {
	await wipeTables(TABLES);
	youtube.reset();
	const db = testDb().db;
	await db.insert(organizations).values({ id: TEST_OWNER.orgId, name: 'Org', creditsRemaining: 100 });
	await db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 'Channel', refreshTokenEnc: 'grant', cursor: SINCE, moderateRepliesSince: SINCE, ...channel });
	for (const [index, row] of rows.entries()) {
		await db.insert(comments).values({ id: idOf(index), channelId: 'UC1', text: 'words', publishedAt: SINCE, status: STATUS[row.verb], decidedBy: 'rule', parentId: row.reply ? 'top' : null });
		await db.insert(moderationActions).values({ commentId: idOf(index), channelId: 'UC1', action: row.verb, reason: 'rule #1', state: row.state });
	}
	return modelRemote(youtube, rows.map((_, index) => [idOf(index), 'published']));
}
async function stored() {
	const db = testDb().db;
	return {
		actions: new Map((await db.select().from(moderationActions).all()).map((row) => [row.commentId, row])),
		comments: new Map((await db.select().from(comments).all()).map((row) => [row.id, row])),
		audits: await db.select().from(auditLog).all()
	};
}
const idsWhere = (rows: Row[], keep: (row: Row) => boolean) => rows.flatMap((row, index) => (keep(row) ? [idOf(index)] : []));
const written = (remote: { writes: { ids: string[] }[] }) => remote.writes.flatMap((write) => write.ids);
const isReply = (rows: Row[]) => (ids: string[]) => ids.every((id) => rows[Number(id.slice(1))].reply);

/** A failure no later run can clear, and one a later run can. */
const parkableArb = fc.constantFrom<[number, string]>([400, 'operationNotSupported'], [403, 'forbidden'], [405, 'methodNotAllowed'], [422, 'invalid']);
const runLevelArb = fc.constantFrom<[number, string] | 'deadline'>([401, 'authError'], [429, 'throttled'], ...QUOTA_REASONS.map((reason): [number, string] => [403, reason]), 'deadline');
const claimArb = fc.constantFrom<Partial<typeof comments.$inferInsert> | null>(null, { status: 'restoring' }, { status: 'approved', humanDispatchToken: 'owner' }, { status: 'approved', humanDispatchState: 'in_flight' });

test('a refused reply write parks just the replies for the owner, who keeps any decision made meanwhile', async () => {
	await fc.assert(
		fc.asyncProperty(rowsArb, parkableArb, claimArb, async (rows, [status, reason], claim) => {
			const remote = await arrange(rows);
			const replies = idsWhere(rows, (row) => row.reply);
			const claimed = claim ? replies[0] : undefined;
			remote.intercept = async (write) => {
				if (isReply(rows)(write.ids)) {
					// The owner's claim commits after the run read the comment, while the write is in flight.
					if (claimed && write.ids.includes(claimed)) await testDb().db.update(comments).set(claim!).where(eq(comments.id, claimed));
					return refusal(status, reason);
				}
			};
			await expect(enforce()).resolves.toEqual({ acted: rows.length - replies.length, outOfCredits: false, replyActionFailures: replies.length });
			const after = await stored();
			for (const [index, row] of rows.entries()) {
				const id = idOf(index);
				expect(after.actions.get(id)).toMatchObject({ action: row.verb, state: row.reply ? 'failed' : 'completed' });
				const comment = after.comments.get(id)!;
				if (id === claimed) expect(comment).toMatchObject({ status: claim!.status, decidedBy: 'rule' });
				else if (row.reply) expect(comment).toMatchObject({ status: 'pending', decidedBy: 'none' });
				else expect(comment).toMatchObject({ status: STATUS[row.verb], decidedBy: 'rule' });
				if (!row.reply) continue;
				expect(after.actions.get(id)!.lastAttemptAt).not.toBeNull();
				expect(after.audits.filter((entry) => entry.commentId === id)).toEqual([expect.objectContaining({ action: 'failed', actor: 'system', authorHandle: null, reason: `reply ${row.verb} refused by YouTube: ${status} ${reason}` })]);
			}
			const writes = remote.writes.length;
			await enforce();
			expect(remote.writes).toHaveLength(writes);
		}),
		{ numRuns: 100 }
	);
});

test('a failure a later run can clear stops the run and parks nothing', async () => {
	await fc.assert(
		fc.asyncProperty(rowsArb.map(withReply), runLevelArb, async (rows, fault) => {
			const remote = await arrange(rows);
			remote.intercept = async (write) => {
				if (isReply(rows)(write.ids)) {
					if (fault === 'deadline') throw new DeadlineExceededError();
					return refusal(...fault);
				}
			};
			const failure = await enforce().catch((error: Error) => error);
			expect(failure).toBeInstanceOf(Error);
			const after = await stored();
			for (const [index, row] of rows.entries()) {
				const id = idOf(index);
				if (row.reply) {
					expect(after.actions.get(id)!.state).not.toMatch(/completed|failed/);
					expect(after.comments.get(id)).toMatchObject({ status: STATUS[row.verb], decidedBy: 'rule' });
				} else expect(after.actions.get(id)!.state).toBe('completed');
			}
			expect(after.audits.filter((entry) => entry.action === 'failed')).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('a refused top-level write stops the run before any reply is written', async () => {
	await fc.assert(
		fc.asyncProperty(fc.tuple(rowsArb.map(withReply), rowArb).map(([rows, top]) => [...rows, { ...top, reply: false }]), parkableArb, async (rows, fault) => {
			const remote = await arrange(rows);
			remote.intercept = async (write) => (isReply(rows)(write.ids) ? undefined : refusal(...fault));
			await expect(enforce()).rejects.toThrow(`failed: ${fault[0]}`);
			expect(written(remote).filter((id) => rows[Number(id.slice(1))].reply)).toEqual([]);
			const after = await stored();
			expect([...after.actions.values()].filter((action) => action.state === 'completed' || action.state === 'failed')).toEqual([]);
			expect(after.audits).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('the owner’s decision on a parked reply reaches YouTube and replaces the failed attempt', async () => {
	const choiceArb = fc.constantFrom(['approve', 'approved', 'published'], ['reject', 'rejected', 'rejected'], ['ban', 'rejected', 'rejected'], ['del', 'deleted', 'deleted']);
	await fc.assert(
		fc.asyncProperty(verbArb, choiceArb, async (verb, [choice, status, shown]) => {
			const remote = await arrange([{ verb, reply: true, state: 'failed' }]);
			await testDb().db.update(comments).set({ status: 'pending', decidedBy: 'none' });
			await expect(enforce()).resolves.toMatchObject({ acted: 0, replyActionFailures: 0 });
			expect(remote.writes).toEqual([]);
			const form = { params: { id: 'UC1' }, request: postForm({ commentId: idOf(0) }, 'http://localhost/channels/UC1/queue'), locals: { user: TEST_OWNER } };
			await expect(queueActions[choice as keyof typeof queueActions](form as never)).resolves.toHaveProperty('success');
			expect(remote.comments.get(idOf(0))!.state).toBe(shown);
			const after = await stored();
			expect(after.actions.get(idOf(0))!.state).toBe('superseded');
			expect(after.comments.get(idOf(0))).toMatchObject({ status, decidedBy: 'human' });
		}),
		{ numRuns: 100 }
	);
});

test('replies are written only while reply moderation is on and quota remains, with deletes capped per run', async () => {
	const many = fc.record({ verb: fc.oneof({ weight: 3, arbitrary: fc.constant<Verb>('delete') }, verbArb), reply: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, fc.constant(false)), state: fc.constant<State>('pending') });
	await fc.assert(
		fc.asyncProperty(fc.array(many, { minLength: 1, maxLength: 24, size: 'max' }), fc.boolean(), fc.boolean(), fc.nat(5_000_000), async (rows, on, exhausted, units) => {
			const remote = await arrange(rows, on ? {} : { moderateRepliesSince: null });
			const now = Date.now();
			await testDb().db.insert(youtubeQuotaUsage).values({ day: pacificDay(now), units, exhaustedAt: exhausted ? new Date(now).toISOString() : null });
			await enforce();
			const sent = new Set(written(remote));
			const open = on && !exhausted;
			const deletes = idsWhere(rows, (row) => row.reply && row.verb === 'delete');
			expect(deletes.filter((id) => sent.has(id))).toHaveLength(open ? Math.min(deletes.length, REPLY_DELETE_CAP_PER_TICK) : 0);
			expect(idsWhere(rows, (row) => row.reply && row.verb !== 'delete').filter((id) => sent.has(id))).toEqual(open ? idsWhere(rows, (row) => row.reply && row.verb !== 'delete') : []);
			expect(idsWhere(rows, (row) => !row.reply).every((id) => sent.has(id))).toBe(true);
			const after = await stored();
			for (const id of idsWhere(rows, (row) => row.reply)) expect(after.actions.get(id)!.state).toBe(sent.has(id) ? 'completed' : 'pending');
		}),
		{ numRuns: 100 }
	);
});

test('without a usable protected identity, a pending removal becomes a hold, a sent reply removal is parked and a sent top-level one waits', async () => {
	const destructive = fc.record({ verb: fc.constantFrom<Verb>('reject', 'ban', 'delete'), reply: fc.boolean(), state: fc.constantFrom<State>('pending', 'dispatched') });
	await fc.assert(
		fc.asyncProperty(fc.array(destructive, { minLength: 1, maxLength: 6 }), async (rows) => {
			const remote = await arrange(rows);
			await testDb().db.insert(channelAllowedHandles).values({ channelId: 'UC1', handle: 'protected-person' });
			const stuck = rows.some((row) => !row.reply && row.state === 'dispatched');
			const failure = await enforce().then(() => null, (error: Error) => error.message);
			const after = await stored();
			if (stuck) {
				expect(failure).toContain('Protected identity is unavailable');
				expect(remote.writes).toEqual([]);
				expect(rows.map((_, index) => after.actions.get(idOf(index))!.state)).toEqual(rows.map((row) => row.state));
			} else {
				expect(failure).toBeNull();
				for (const [index, row] of rows.entries()) {
					const id = idOf(index);
					expect(after.comments.get(id)).toMatchObject({ status: 'pending', decidedBy: 'none' });
					if (row.state === 'pending') {
						expect(after.actions.get(id)).toMatchObject({ action: 'hold', reason: 'protected identity unresolved', state: 'completed' });
						expect(remote.comments.get(id)).toEqual({ state: 'heldForReview', banned: false });
						expect(after.audits.filter((entry) => entry.commentId === id).map((entry) => entry.action).sort()).toEqual(['hold', 'queue']);
					} else {
						expect(after.actions.get(id)).toMatchObject({ action: row.verb, state: 'failed' });
						expect(remote.comments.get(id)!.state).toBe('published');
						expect(after.audits.filter((entry) => entry.commentId === id)).toEqual([expect.objectContaining({ action: 'failed', reason: `reply ${row.verb} not sent: protected identity unavailable` })]);
					}
				}
			}
		}),
		{ numRuns: 100 }
	);
});

test('the protection guard costs the same number of statements however many actions it covers', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 40 }), async (size) => {
			const cost = async (count: number) => {
				await arrange(Array.from({ length: count }, (): Row => ({ verb: 'reject', reply: false, state: 'pending' })));
				await testDb().db.insert(channelAllowedHandles).values({ channelId: 'UC1', handle: 'protected-person' });
				const measured = await countDbStatements(testDb().db, enforce);
				expect(measured.value.acted).toBe(count);
				return measured.count;
			};
			expect(await cost(size)).toBe(await cost(1));
		}),
		{ numRuns: 100 }
	);
});

test('a run reports how many replies it parked, and parking never moves the scan checkpoint', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.boolean(), fc.constantFrom(null, 'page-2'), async (count, refused, pageToken) => {
			const remote = await arrange(Array.from({ length: count }, (): Row => ({ verb: 'hold', reply: true, state: 'pending' })));
			youtube.handlers.threads = () => listPage([thread('new-comment', '2026-02-01T00:00:00.000Z')], pageToken);
			remote.intercept = async (write) => (refused && !write.ids.includes('new-comment') ? refusal(400, 'operationNotSupported') : undefined);
			const result = await runChannel('UC1');
			if (refused) expect(result.replyActionFailures).toBe(count);
			else expect(result).not.toHaveProperty('replyActionFailures');
			const channel = (await testDb().db.select().from(channels).get())!;
			expect({ cursor: channel.cursor, scanCursor: channel.scanCursor, nextPageToken: channel.nextPageToken }).toEqual(
				pageToken ? { cursor: SINCE, scanCursor: '2026-02-01T00:00:00.000Z', nextPageToken: pageToken } : { cursor: '2026-02-01T00:00:00.000Z', scanCursor: null, nextPageToken: null }
			);
		}),
		{ numRuns: 100 }
	);
});
