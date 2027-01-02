import type { InStatement } from '@libsql/client';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

vi.mock('$env/dynamic/private', () => ({ env: { DRY_RUN: 'false' } }));

import { auditLog, channels, comments, moderationActions } from '$lib/server/db/schema';
import { setupTestDb, statementSql, testDb, wipeTables } from '$lib/server/testdb';
import { AT, CLAIM_CHANNEL, commentRow, seedAudit, seedClaim, seedComment, seedOwnedChannel } from './claim-fixtures';
import { finalizeHumanIntent, humanFinalStatus, runEnforcement } from './enforcement';
import { createFakeYoutube, modelRemote, refusal, type RemoteState } from './fake-youtube';

const TABLES = ['audit_log', 'moderation_actions', 'comments', 'channels', 'organizations'];
setupTestDb(TABLES);

const youtube = createFakeYoutube();
beforeEach(() => {
	youtube.reset();
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

const VERBS = ['approve', 'restore', 'reject', 'delete', 'ban'] as const;
type Verb = (typeof VERBS)[number];
const verbArb = fc.constantFrom<Verb>(...VERBS);
const SHOWN: Record<'approved' | 'rejected' | 'deleted', RemoteState> = { approved: 'published', rejected: 'rejected', deleted: 'deleted' };
const stagedVerbArb = fc.constantFrom('hold', 'reject', 'ban', 'delete');
const STAGED_OUTCOME: Record<string, string> = { hold: 'held', reject: 'rejected', ban: 'rejected', delete: 'deleted' };
const idOf = (index: number) => `c${index}`;
const reconcile = (expected?: typeof channels.$inferSelect) => runEnforcement(CLAIM_CHANNEL, 'token', undefined, null, 0, expected);
const actionRows = async () => new Map((await testDb().db.select().from(moderationActions).all()).map((row) => [row.commentId, row]));

async function reset(remoteStates: RemoteState[]) {
	await wipeTables(TABLES);
	youtube.reset();
	await seedOwnedChannel();
	return modelRemote(youtube, remoteStates.map((state, index) => [idOf(index), state]));
}

const BROKEN = ['systemActor', 'otherComment', 'otherChannel', 'unsupported', 'missingRow', 'unbound'] as const;
const claimArb = fc.record({
	binding: fc.oneof({ weight: 3, arbitrary: verbArb }, { weight: 2, arbitrary: fc.constantFrom(...BROKEN) }),
	/** Unrelated history, newer or as old as the bound intent. */
	noise: fc.array(fc.record({ verb: verbArb, actor: fc.constantFrom('user', 'system'), later: fc.boolean() }), { maxLength: 3 }),
	reserved: fc.oneof({ weight: 5, arbitrary: fc.constant(null) }, fc.constantFrom('token', 'state')),
	gone: fc.boolean(),
	staged: fc.option(fc.record({ action: stagedVerbArb, state: fc.constantFrom('pending', 'dispatched', 'cancelling', 'failed', 'completed') }), { nil: null })
});
type Claim = typeof claimArb extends fc.Arbitrary<infer T> ? T : never;
const verbOf = (claim: Claim) => (claim.reserved === null && (VERBS as readonly string[]).includes(claim.binding) ? (claim.binding as Verb) : null);

async function seedRestoring(id: string, claim: Claim) {
	for (const noise of claim.noise) await seedAudit(id, noise.verb, { actor: noise.actor, createdAt: noise.later ? '2026-02-01T00:00:00.000Z' : AT });
	await seedComment(id, { status: 'restoring', decidedBy: 'human' });
	const bound = {
		systemActor: () => seedAudit(id, 'reject', { actor: 'system' }),
		otherComment: () => seedAudit('another-comment', 'reject'),
		otherChannel: () => seedAudit(id, 'reject', { channelId: 'other' }),
		unsupported: () => seedAudit(id, 'dry-run'),
		missingRow: async () => 999_999,
		unbound: async () => null
	};
	const intent = claim.binding in bound ? await bound[claim.binding as keyof typeof bound]() : await seedAudit(id, claim.binding);
	await testDb().db.update(comments).set({
		restoreIntentId: intent,
		humanDispatchToken: claim.reserved === 'token' ? 'owner' : null,
		humanDispatchState: claim.reserved ? 'uncertain' : null
	}).where(eq(comments.id, id));
	if (claim.staged) await testDb().db.insert(moderationActions).values({ commentId: id, channelId: CLAIM_CHANNEL, reason: 'staged', authorHandle: 'a.handle', ...claim.staged });
}

test('recovery replays exactly the intent each claim is bound to, and leaves every other claim for its owner', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(claimArb, { minLength: 1, maxLength: 4 }), async (claims) => {
			const remote = await reset(claims.map((claim) => (claim.gone ? 'deleted' : 'published')));
			for (const [index, claim] of claims.entries()) await seedRestoring(idOf(index), claim);
			const before = { actions: await actionRows(), comments: await Promise.all(claims.map((_, index) => commentRow(idOf(index)))) };
			let inFlight = 0;
			remote.intercept = async () => {
				// One recorded write settles before the next starts.
				expect(++inFlight).toBe(1);
				await new Promise((settle) => setImmediate(settle));
				inFlight--;
			};
			await reconcile();
			const settled = await actionRows();
			const audits = await testDb().db.select().from(auditLog).where(eq(auditLog.reason, 'staged')).all();
			for (const [index, claim] of claims.entries()) {
				if (!verbOf(claim) || !claim.staged) continue;
				const { action, state } = claim.staged;
				const agrees = STAGED_OUTCOME[action] === (claim.gone ? 'deleted' : humanFinalStatus(verbOf(claim)!));
				// Only a sent write that agrees with the owner is done; a sent one that disagrees waits for a correction.
				const next = { pending: 'superseded', failed: 'superseded', completed: 'completed', dispatched: agrees ? 'completed' : 'cancelling', cancelling: agrees ? 'superseded' : 'cancelling' }[state];
				expect(settled.get(idOf(index))!.state).toBe(next);
				expect(audits.filter((row) => row.commentId === idOf(index))).toEqual(state === 'dispatched' && agrees ? [expect.objectContaining({ channelId: CLAIM_CHANNEL, action, actor: 'system', authorHandle: 'a.handle' })] : []);
			}
			// A dispatched write that was still travelling may land after the owner's.
			for (const [index, claim] of claims.entries()) {
				if (verbOf(claim) && claim.staged?.state === 'dispatched' && !claim.gone && claim.binding !== 'delete') {
					remote.comments.set(idOf(index), { state: claim.staged.action === 'hold' ? 'heldForReview' : claim.staged.action === 'delete' ? 'deleted' : 'rejected', banned: false });
				}
			}
			for (let run = 0; run < 3; run++) await reconcile();
			const after = await actionRows();
			for (const [index, claim] of claims.entries()) {
				const id = idOf(index);
				const verb = verbOf(claim);
				const stored = await commentRow(id);
				if (!verb) {
					expect(stored).toEqual(before.comments[index]);
					expect(after.get(id)).toEqual(before.actions.get(id));
					expect(remote.writes.filter((write) => write.ids.includes(id))).toEqual([]);
					continue;
				}
				const status = claim.gone ? 'deleted' : humanFinalStatus(verb)!;
				const lateDelete = claim.staged?.state === 'dispatched' && claim.staged.action === 'delete' && !claim.gone && claim.binding !== 'delete';
				expect(stored).toMatchObject({ status: lateDelete ? 'deleted' : status, decidedBy: 'human', restoreIntentId: null, humanDispatchToken: null, humanDispatchState: null });
				expect(remote.comments.get(id)!.state).toBe(SHOWN[lateDelete ? 'deleted' : status]);
				if (claim.staged && claim.staged.state !== 'failed') expect(['completed', 'superseded']).toContain(after.get(id)!.state);
				if (claim.staged?.state === 'failed') expect(after.get(id)!.state).toBe('superseded');
			}
		}),
		{ numRuns: 100 }
	);
});

test('a finalizer holding an older intent changes no claim, and re-arms a completed action only when no other write owns the comment', async () => {
	const ownerArb = fc.constantFrom(
		{ token: null, state: null },
		{ token: 'mine', state: 'in_flight' },
		{ token: 'mine', state: 'uncertain' },
		{ token: 'theirs', state: 'in_flight' },
		{ token: null, state: 'uncertain' }
	);
	const statusArb = fc.constantFrom('restoring', 'approved', 'rejected', 'deleted', 'pending', 'held');
	await fc.assert(
		fc.asyncProperty(verbArb, verbArb, stagedVerbArb, statusArb, ownerArb, async (older, newer, staged, status, owner) => {
			await reset(['published']);
			const stale = await seedAudit(idOf(0), older);
			await seedClaim(idOf(0), newer);
			await testDb().db.update(comments).set({ status, humanDispatchToken: owner.token, humanDispatchState: owner.state });
			await testDb().db.insert(moderationActions).values({ commentId: idOf(0), channelId: CLAIM_CHANNEL, action: staged, reason: 'staged', state: 'completed' });
			const before = { comment: await commentRow(idOf(0)), audits: await testDb().db.select().from(auditLog).all() };

			await expect(finalizeHumanIntent(CLAIM_CHANNEL, idOf(0), older, stale, undefined, owner.state ? 'mine' : undefined)).resolves.toBe(false);

			expect(await commentRow(idOf(0))).toEqual(before.comment);
			expect(await testDb().db.select().from(auditLog).all()).toEqual(before.audits);
			const othersWrite = owner.state !== null && !(owner.token === 'mine' && owner.state === 'in_flight');
			const kept = othersWrite || status === humanFinalStatus(older);
			expect((await actionRows()).get(idOf(0))!.state).toBe(kept ? 'completed' : status === 'pending' || status === 'held' ? 'pending' : 'cancelling');
		}),
		{ numRuns: 150 }
	);
});

test('a claim whose write is refused is reported and retried by a later tick, while the others settle', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.record({ verb: verbArb, refused: fc.boolean() }), { minLength: 1, maxLength: 5 }), async (claims) => {
			const remote = await reset(claims.map(() => 'published'));
			for (const [index, { verb }] of claims.entries()) await seedClaim(idOf(index), verb);
			remote.intercept = async ({ ids: [id] }) => (claims[Number(id.slice(1))].refused ? refusal(400, 'processingFailure') : undefined);
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			error.mockClear();

			await reconcile();

			const reported = error.mock.calls.join();
			for (const [index, { verb, refused }] of claims.entries()) {
				expect((await commentRow(idOf(index))).status).toBe(refused ? 'restoring' : humanFinalStatus(verb));
				expect(reported.includes(`comment ${idOf(index)}`)).toBe(refused);
			}
			remote.intercept = async () => {};
			await reconcile();
			for (const [index, { verb }] of claims.entries()) expect((await commentRow(idOf(index))).status).toBe(humanFinalStatus(verb));
		}),
		{ numRuns: 100 }
	);
});

test('a malformed recovery checkpoint stops recovery before anything is written', async () => {
	const valid = { cycleId: 'cycle', afterId: null, endId: 'c9', done: false };
	const nonText = fc.constantFrom<unknown>(undefined, null, 7, '', {});
	const brokenArb = fc.oneof(
		fc.constant(null),
		nonText.map((cycleId) => ({ ...valid, cycleId })),
		nonText.map((endId) => ({ ...valid, endId })),
		fc.constantFrom<unknown>(undefined, 7, {}).map((afterId) => ({ ...valid, afterId })),
		fc.constantFrom<unknown>(undefined, null, 'no', 0).map((done) => ({ ...valid, done }))
	);
	await fc.assert(
		fc.asyncProperty(brokenArb, verbArb, async (checkpoint, verb) => {
			const remote = await reset(['published']);
			await seedClaim(idOf(0), verb);
			await testDb().db.update(channels).set({ humanRecoveryCursor: JSON.stringify(checkpoint) });

			await expect(reconcile()).rejects.toThrow('invalid human recovery checkpoint');

			expect(remote.writes).toEqual([]);
			expect((await commentRow(idOf(0))).status).toBe('restoring');
		}),
		{ numRuns: 100 }
	);
});

type Change = 'deactivate' | 'connector' | 'lease' | 'cycle' | 'checkpoint' | 'released' | 'rebound' | 'decided';

test('recovery stops or skips when its channel, lease, checkpoint or claim changes under it', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(verbArb, { minLength: 1, maxLength: 3 }),
			fc.nat(2),
			fc.constantFrom<Change>('deactivate', 'connector', 'lease', 'cycle', 'checkpoint', 'released', 'rebound', 'decided'),
			fc.boolean(),
			async (verbs, pick, change, afterGuard) => {
				const target = pick % verbs.length;
				const remote = await reset(verbs.map(() => 'published'));
				for (const [index, verb] of verbs.entries()) await seedClaim(idOf(index), verb);
				const replacement = await seedAudit(idOf(target), 'approve');
				await testDb().db.update(channels).set({ leaseExpiresAt: AT });
				const expected = (await testDb().db.select().from(channels).get())!;
				let successor: string | null = null;
				const successorWrites: Record<Change, () => Promise<unknown>> = {
					deactivate: () => testDb().db.update(channels).set({ active: 0 }),
					connector: () => testDb().db.update(channels).set({ refreshTokenEnc: 'new-grant' }),
					lease: () => testDb().db.update(channels).set({ leaseExpiresAt: 'successor' }),
					cycle: async () => {
						const cursor = JSON.parse((await testDb().db.select().from(channels).get())!.humanRecoveryCursor!);
						successor = JSON.stringify({ ...cursor, cycleId: 'successor' });
						await testDb().db.update(channels).set({ humanRecoveryCursor: successor });
					},
					checkpoint: async () => {
						const cursor = JSON.parse((await testDb().db.select().from(channels).get())!.humanRecoveryCursor!);
						successor = JSON.stringify({ ...cursor, done: true });
						await testDb().db.update(channels).set({ humanRecoveryCursor: successor });
					},
					released: () => testDb().db.update(comments).set({ status: 'pending', restoreIntentId: null }).where(eq(comments.id, idOf(target))),
					rebound: () => testDb().db.update(comments).set({ restoreIntentId: replacement }).where(eq(comments.id, idOf(target))),
					decided: () => testDb().db.update(comments).set({ status: 'approved', restoreIntentId: null }).where(eq(comments.id, idOf(target)))
				};
				const execute = testDb().client.execute.bind(testDb().client);
				let lookups = 0;
				let due = false;
				// The change commits right after the target's intent is read, or after the connector check that follows.
				const spy = vi.spyOn(testDb().client, 'execute').mockImplementation(async (statement: InStatement) => {
					const result = await execute(statement);
					const sql = statementSql(statement);
					const lookup = sql.startsWith('select') && sql.includes('from "audit_log"');
					if (lookup && lookups++ === target) due = true;
					if (due && (afterGuard ? sql.startsWith('update "channels" set "active"') : lookup)) {
						due = false;
						spy.mockRestore();
						await successorWrites[change]();
					}
					return result;
				});
				const failure = await reconcile(expected).then(() => null, (error: Error) => error.message);
				spy.mockRestore();
				const written = remote.writes.flatMap((write) => write.ids);
				const all = verbs.map((_, index) => idOf(index));
				if (change === 'deactivate' || change === 'connector') {
					// The guard that already passed lets that one write go out.
					expect(failure).toContain('deactivated');
					expect(written).toEqual(all.slice(0, written.length));
					expect(written.length).toBeLessThanOrEqual(target + (afterGuard ? 1 : 0));
				} else {
					expect(failure).toBeNull();
					if (change === 'lease' || change === 'cycle' || change === 'checkpoint') expect(written).toEqual(all.slice(0, target + 1));
					else expect(written).toEqual(all.filter((_, index) => index !== target));
					if (successor) expect((await testDb().db.select().from(channels).get())!.humanRecoveryCursor).toBe(successor);
				}
			}
		),
		{ numRuns: 100 }
	);
});
