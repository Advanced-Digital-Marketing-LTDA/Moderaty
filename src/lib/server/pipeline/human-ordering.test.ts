import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

vi.mock('$env/dynamic/private', () => ({ env: { DRY_RUN: 'false', GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' } }));
vi.mock('$lib/server/crypto', () => ({ decrypt: () => 'refresh-token' }));

import { TEST_OWNER, postForm, setupTestDb, statementSql, testDb, wipeTables } from '$lib/server/testdb';
import { actions as queue } from '../../../routes/(app)/channels/[id]/queue/+page.server';
import { actions as log } from '../../../routes/(app)/channels/[id]/log/+page.server';
import { auditLog, channels, comments, moderationActions } from '$lib/server/db/schema';
import { DeadlineExceededError, RequestNotSentError } from '$lib/server/http';
import * as youtubeClient from '$lib/server/youtube';
import { AT, CLAIM_CHANNEL, commentRow, seedAudit, seedClaim, seedComment, seedOwnedChannel } from './claim-fixtures';
import { applyHumanIntent, finalizeHumanIntent, humanFinalStatus, runEnforcement } from './enforcement';
import { createFakeYoutube, modelRemote, refusal, type RemoteState } from './fake-youtube';
import { HumanDispatchChangedError, HumanDispatchUncertainError, HumanFinalizeError, executeHumanDispatch, reserveHumanDispatch } from './human-dispatch';
import { stageDecisions } from './staging';

const TABLES = ['audit_log', 'moderation_actions', 'comments', 'channels', 'organizations', 'channel_allowed_handles'];
setupTestDb(TABLES);

const youtube = createFakeYoutube();
beforeEach(() => {
	youtube.reset();
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const verbArb = fc.constantFrom('approve', 'restore', 'reject', 'delete', 'ban');
const reconcile = (deadline?: number) => runEnforcement(CLAIM_CHANNEL, 'token', deadline, null, 0);
const cursor = async () => JSON.parse((await testDb().db.select().from(channels).get())!.humanRecoveryCursor ?? 'null');
const event = (commentId: string) => ({ params: { id: CLAIM_CHANNEL }, locals: { user: TEST_OWNER }, request: postForm({ commentId }) }) as never;

async function reset(states: [string, RemoteState][] = []) {
	await wipeTables(TABLES);
	youtube.reset();
	await seedOwnedChannel();
	return modelRemote(youtube, states);
}
/** Restoring rows whose binding is missing: recovery looks at each and writes nothing. */
async function seedUnbound(ids: string[]) {
	for (const id of ids) await seedComment(id, { status: 'restoring' });
}
const idAt = (index: number) => `r${String(index).padStart(3, '0')}`;

test('each tick visits at most 25 claims of a fixed cycle, and a later cycle picks up what arrived meanwhile', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 60 }), fc.array(fc.nat(59), { maxLength: 3 }), fc.boolean(), async (size, picks, reserveTail) => {
			const bound = [...new Set(picks.map((pick) => pick % size))];
			vi.mocked(console.warn).mockClear();
			const remote = await reset([...bound.map((index): [string, RemoteState] => [idAt(index), 'published']), ['a-new', 'published'], ['z-new', 'published']]);
			for (let index = 0; index < size; index++) {
				if (bound.includes(index)) await seedClaim(idAt(index), 'reject');
				else await seedUnbound([idAt(index)]);
			}
			const visits = () => vi.mocked(console.warn).mock.calls.filter(([message]) => String(message).includes('no valid bound')).length + remote.writes.length;
			await reconcile();
			const first = await cursor();
			expect(visits()).toBe(Math.min(size, 25));
			expect(first).toMatchObject({ endId: idAt(size - 1), done: size <= 25 });

			await seedClaim('a-new', 'reject');
			await seedClaim('z-new', 'reject');
			if (reserveTail) await testDb().client.execute(`UPDATE comments SET human_dispatch_token = 'owner', human_dispatch_state = 'uncertain' WHERE status = 'restoring' AND id > '${first.afterId}' AND id LIKE 'r%'`);
			const reached = reserveTail ? Math.min(size, 25) : size;
			for (let tick = 1; tick < Math.ceil(size / 25); tick++) {
				const before = visits();
				await reconcile();
				expect(visits() - before).toBeLessThanOrEqual(25);
				expect((await cursor()).cycleId).toBe(first.cycleId);
				if (reserveTail) break;
			}
			// The cycle ends at its own end: rows added after it started wait.
			expect(await cursor()).toMatchObject({ cycleId: first.cycleId, done: true });
			expect(remote.writes.flatMap((write) => write.ids).sort()).toEqual(bound.filter((index) => index < reached).map(idAt).sort());

			await reconcile();
			expect((await cursor()).cycleId).not.toBe(first.cycleId);
			expect(remote.writes.flatMap((write) => write.ids)).toContain('a-new');
		}),
		{ numRuns: 100 }
	);
});

test('reserved claims cost recovery nothing however many pile up', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 500, max: 2000 }), async (reserved) => {
			const cost = async (count: number) => {
				await reset([['z-claim', 'published']]);
				await testDb().client.execute({
					sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
						INSERT INTO comments (id, channel_id, text, published_at, status, decided_by, human_dispatch_token, human_dispatch_state)
						SELECT printf('a-%05d', i), '${CLAIM_CHANNEL}', 'x', '${AT}', 'restoring', 'human', printf('token-%05d', i), 'uncertain' FROM n WHERE i < ?`,
					args: [count, count]
				});
				await seedClaim('z-claim', 'reject');
				const execute = testDb().client.execute.bind(testDb().client);
				let steps = 0;
				const spy = vi.spyOn(testDb().client, 'execute').mockImplementation(async (statement, args) => {
					const result = await execute(statement, args);
					const sql = statementSql(statement);
					if (sql.startsWith('select ') && sql.includes('from "comments"') && sql.includes('"human_dispatch_token" is null')) {
						const stats = await execute({ sql: 'SELECT nstep FROM sqlite_stmt WHERE sql = ?', args: [sql] });
						steps += stats.rows.reduce((total, row) => total + Number(row.nstep), 0);
					}
					return result;
				});
				await reconcile();
				spy.mockRestore();
				expect((await commentRow('z-claim')).status).toBe('rejected');
				return steps;
			};
			const alone = await cost(1);
			expect(await cost(reserved)).toBeLessThan(alone + 200);
		}),
		{ numRuns: 100 }
	);
});

test('a deadline part-way through a page keeps the finished claims and retries only the rest, each written once', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(verbArb, { minLength: 2, maxLength: 6 }), fc.nat(), async (verbs, pick) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const remote = await reset(verbs.map((_, index) => [idAt(index), 'published']));
			for (const [index, verb] of verbs.entries()) await seedClaim(idAt(index), verb);
			const last = pick % (verbs.length - 1);
			const deadline = Date.now() + 60_000;
			remote.intercept = async (_, index) => {
				if (index === last) vi.setSystemTime(deadline + 1);
			};
			await expect(reconcile(deadline)).rejects.toThrow(DeadlineExceededError);
			expect(await cursor()).toMatchObject({ afterId: idAt(last), done: false });
			await reconcile();
			expect(remote.writes.flatMap((write) => write.ids)).toEqual(verbs.map((_, index) => idAt(index)));
			expect(await cursor()).toMatchObject({ done: true });
			vi.useRealTimers();
		}),
		{ numRuns: 100 }
	);
});

test('a claim is only dispatched when enough request time is left, and an expired write never begins', async () => {
	await fc.assert(
		fc.asyncProperty(verbArb, fc.oneof(fc.integer({ min: 1, max: 4_999 }), fc.integer({ min: 5_000, max: 600_000 })), fc.integer({ min: 0, max: 1_000_000 }), async (verb, budget, past) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const remote = await reset([[idAt(0), 'published']]);
			await seedClaim(idAt(0), verb);
			const before = await commentRow(idAt(0));
			const early = await applyHumanIntent(idAt(0), verb, 'token', Date.now() - past - 1).catch((error: unknown) => error);
			expect(early).toBeInstanceOf(RequestNotSentError);
			expect((early as RequestNotSentError).cause).toBeInstanceOf(DeadlineExceededError);
			expect(remote.writes).toEqual([]);
			const run = await reconcile(Date.now() + budget).then(() => true, (error: Error) => error);
			if (budget < 5_000) {
				expect(run).toBeInstanceOf(DeadlineExceededError);
				expect(remote.writes).toEqual([]);
				expect(await commentRow(idAt(0))).toEqual(before);
			} else {
				expect(run).toBe(true);
				expect((await commentRow(idAt(0))).status).toBe(humanFinalStatus(verb));
			}
			vi.useRealTimers();
		}),
		{ numRuns: 100 }
	);
});

/** Every way one write for a comment can be travelling: an owner's click, or a correction of a raced hold. */
type Origin = 'approve' | 'reject' | 'del' | 'ban' | 'undo' | 'correction';
const originArb = fc.constantFrom<Origin>('approve', 'reject', 'del', 'ban', 'undo', 'correction');
const RESULT: Record<Origin, { status: string; shown: RemoteState }> = {
	approve: { status: 'approved', shown: 'published' },
	reject: { status: 'rejected', shown: 'rejected' },
	del: { status: 'deleted', shown: 'deleted' },
	ban: { status: 'rejected', shown: 'rejected' },
	undo: { status: 'approved', shown: 'published' },
	correction: { status: 'rejected', shown: 'rejected' }
};

async function prepare(origin: Origin, leftover: boolean) {
	const remote = await reset([[idAt(0), 'published']]);
	if (origin === 'undo') {
		await seedComment(idAt(0), { status: 'held', decidedBy: 'ai' });
		await seedAudit(idAt(0), 'reject', { actor: 'system' });
	} else if (origin === 'correction') {
		await seedComment(idAt(0), { status: 'rejected', decidedBy: 'human' });
		if (leftover) await testDb().db.update(comments).set({ restoreIntentId: await seedAudit(idAt(0), 'restore') });
		await testDb().db.insert(moderationActions).values({ commentId: idAt(0), channelId: CLAIM_CHANNEL, action: 'hold', reason: 'raced', state: 'cancelling' });
	} else await seedComment(idAt(0));
	return remote;
}
const start = (origin: Origin): Promise<unknown> => {
	if (origin === 'correction') return reconcile();
	return origin === 'undo' ? Promise.resolve(log.undo(event(idAt(0)))) : Promise.resolve(queue[origin](event(idAt(0))));
};
const rescan = () =>
	stageDecisions(CLAIM_CHANNEL, [{
		comment: { id: idAt(0), threadId: 't', videoId: null, authorChannelId: 'a', authorName: 'A', text: 'words', publishedAt: AT },
		status: 'approved', decidedBy: 'allowlist', matchedRuleId: null, aiScore: null, auditAction: 'approve', reason: 'rescan', youtubeAction: null
	}], { rescan: { scanStamp: 'scan' } });

test('while one write is travelling, nothing else writes or settles that comment', async () => {
	const interferenceArb = fc.constantFrom('reconcile', 'rescan', 'approve', 'reject', 'undo', 'finalize');
	await fc.assert(
		fc.asyncProperty(originArb, fc.boolean(), fc.array(interferenceArb, { minLength: 1, maxLength: 3 }), async (origin, leftover, interference) => {
			const remote = await prepare(origin, leftover);
			const binding = (await commentRow(idAt(0))).restoreIntentId;
			let release!: () => void;
			let entered!: () => void;
			const travelling = new Promise<void>((done) => { entered = done; });
			const landed = new Promise<void>((done) => { release = done; });
			remote.intercept = async () => {
				entered();
				await landed;
			};
			const original = start(origin);
			await travelling;
			const held = await commentRow(idAt(0));
			expect(held.humanDispatchState).toBe('in_flight');
			for (const other of interference) {
				if (other === 'reconcile') await reconcile();
				else if (other === 'rescan') await rescan();
				else if (other === 'finalize') await finalizeHumanIntent(CLAIM_CHANNEL, idAt(0), 'approve', held.restoreIntentId ?? 0);
				// The owner is told that a second decision did not go through.
				else expect(await start(other as Origin).catch((refused: unknown) => refused)).toMatchObject({ status: other === 'undo' ? 409 : 404 });
				expect(await commentRow(idAt(0))).toMatchObject({ status: held.status, restoreIntentId: held.restoreIntentId, humanDispatchToken: held.humanDispatchToken, humanDispatchState: 'in_flight' });
			}
			expect(remote.writes).toHaveLength(1);
			release();
			await original;
			expect(await commentRow(idAt(0))).toMatchObject({ status: RESULT[origin].status, humanDispatchToken: null, humanDispatchState: null });
			expect(remote.comments.get(idAt(0))!.state).toBe(RESULT[origin].shown);
			// A correction follows the decided status and leaves an older binding as it found it.
			if (origin === 'correction') expect((await commentRow(idAt(0))).restoreIntentId).toBe(binding);
		}),
		{ numRuns: 100 }
	);
});

test('an unconfirmed write keeps its claim and is never repeated, and one that certainly did not land can be retried', async () => {
	const faultArb = fc.constantFrom('lost', 'expired', 'serverError', 'refused', 'notSent', 'tokenRefused', 'busy');
	await fc.assert(
		fc.asyncProperty(
			// A correction asks for no token of its own, so its token cannot be refused.
			originArb.chain((origin) => fc.tuple(fc.constant(origin), origin === 'correction' ? faultArb.filter((fault) => fault !== 'tokenRefused') : faultArb)),
			async ([origin, fault]) => {
			const remote = await prepare(origin, false);
			const audits = (await testDb().db.select().from(auditLog).all()).length;
			remote.intercept = async () => {
				if (fault === 'lost') throw new TypeError('connection lost');
				if (fault === 'expired') throw new DeadlineExceededError();
				if (fault === 'serverError') return refusal(500, 'backendError');
				if (fault === 'refused') return refusal(400, 'processingFailure');
			};
			const spies = [];
			if (fault === 'notSent') {
				const unsent = async () => { throw new RequestNotSentError(new DeadlineExceededError()); };
				spies.push(vi.spyOn(youtubeClient, 'setModerationStatus').mockImplementation(unsent), vi.spyOn(youtubeClient, 'deleteComment').mockImplementation(unsent));
			}
			if (fault === 'tokenRefused') youtube.handlers.token = () => refusal(400, 'invalid_grant');
			if (fault === 'busy') {
				const execute = testDb().client.execute.bind(testDb().client);
				let blocked = false;
				spies.push(vi.spyOn(testDb().client, 'execute').mockImplementation(async (statement, args) => {
					if (!blocked && statementSql(statement).startsWith('update "comments" set "human_dispatch_token"')) {
						blocked = true;
						throw Object.assign(new Error('database is busy'), { code: 'SQLITE_BUSY' });
					}
					return execute(statement, args);
				}));
			}
			const answer = await start(origin).catch((error: unknown) => error);
			for (const spy of spies) spy.mockRestore();
			const after = await commentRow(idAt(0));
			const uncertain = ['lost', 'expired', 'serverError'].includes(fault);
			if (origin !== 'correction') {
				// The owner hears of success only when the write landed; a busy database is retried within the request.
				expect(Object.hasOwn(answer as object, 'success')).toBe(fault === 'busy');
				if (uncertain) expect(answer).toMatchObject({ status: 500 });
			}
			remote.intercept = async () => {};
			youtube.handlers.token = () => ({ access_token: 'token' });
			const sent = remote.writes.length;
			if (uncertain) {
				expect(after).toMatchObject({ humanDispatchState: 'uncertain' });
				expect(after.humanDispatchToken).not.toBeNull();
				// Nothing newer may race the write that might still land.
				await reconcile();
				for (const other of ['approve', 'reject', 'undo'] as const) await expect(await start(other).catch((refused: unknown) => refused)).toMatchObject({ status: other === 'undo' ? 409 : 404 });
				await testDb().db.update(comments).set({ status: 'pending' });
				await testDb().db.delete(moderationActions);
				await testDb().db.insert(moderationActions).values({ commentId: idAt(0), channelId: CLAIM_CHANNEL, action: 'hold', reason: 'newer', state: 'pending' });
				await reconcile();
				expect(remote.writes).toHaveLength(sent);
				expect(await commentRow(idAt(0))).toMatchObject({ humanDispatchState: 'uncertain', humanDispatchToken: after.humanDispatchToken });
			} else {
				expect(after).toMatchObject({ humanDispatchToken: null, humanDispatchState: null });
				if (fault === 'busy') {
					expect(after.status).toBe(RESULT[origin].status);
				} else {
					if (origin === 'correction') {
						expect((await testDb().db.select().from(moderationActions).get())!.state).toBe('cancelling');
						await reconcile();
						expect((await testDb().db.select().from(moderationActions).get())!.state).toBe('superseded');
					} else {
						// The click is undone whole: the comment is back where it was, with no intent left behind.
						if (origin !== 'undo') expect(after).toMatchObject({ status: 'pending', restoreIntentId: null });
						expect(await testDb().db.select().from(auditLog).all()).toHaveLength(audits);
						await start(origin);
						expect((await commentRow(idAt(0))).status).toBe(RESULT[origin].status);
					}
				}
			}
		}),
		{ numRuns: 100 }
	);
});

test('a reserved write is not sent once its claim changed, and a change or a lost reply during it is reported with its cause', async () => {
	const changeArb = fc.constantFrom<Partial<typeof comments.$inferInsert>>({ status: 'approved' }, { restoreIntentId: null }, { humanDispatchToken: 'other' }, { humanDispatchState: 'uncertain' });
	await fc.assert(
		fc.asyncProperty(verbArb, fc.constantFrom('before', 'during', 'lost'), changeArb, async (verb, when, change) => {
			const remote = await reset([[idAt(0), 'published']]);
			const dispatch = (await reserveHumanDispatch(CLAIM_CHANNEL, idAt(0), await seedClaim(idAt(0), verb)))!;
			const alter = () => testDb().db.update(comments).set(change);
			const lost = new TypeError('connection lost');
			if (when === 'before') await alter();
			remote.intercept = async () => {
				if (when === 'lost') throw lost;
				await alter();
			};

			const failure = await executeHumanDispatch(dispatch, verb, 'token').catch((error: unknown) => error);

			expect(remote.writes).toHaveLength(when === 'before' ? 0 : 1);
			if (when === 'before') expect(failure).toBeInstanceOf(HumanDispatchChangedError);
			else if (when === 'during') {
				expect(failure).toBeInstanceOf(HumanFinalizeError);
				expect((failure as Error).cause).toBeInstanceOf(HumanDispatchChangedError);
			} else {
				expect(failure).toBeInstanceOf(HumanDispatchUncertainError);
				expect((failure as Error).cause).toBeInstanceOf(Error);
			}
		}),
		{ numRuns: 100 }
	);
});
