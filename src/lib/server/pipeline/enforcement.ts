import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import { maybeTriggerAutoTopUp } from '$lib/server/billing/autotopup';
import { loadProtectedIdentities, loadProtectedAuthors, type ProtectedIdentities } from '$lib/server/allowlist';
import { hasHumanClaim } from './human-claims';
import { db } from '$lib/server/db';
import { auditLog, channels, comments, moderationActions } from '$lib/server/db/schema';
import { readQuotaExhaustedToday, REPLY_DELETE_CAP_PER_TICK, REPLY_WRITE_RESERVE_UNITS } from '$lib/server/quota';
import { assertBeforeDeadline, DeadlineExceededError, RequestNotSentError } from '$lib/server/http';
import {
	CommentNotFoundError,
	deleteComment,
	fetchCommentAuthorIds,
	fetchAuthorHandles,
	resolveHandleChannelId,
	setModerationStatus,
	YOUTUBE_ID_BATCH_SIZE
} from '$lib/server/youtube';
import type { OutstandingAction, YoutubeAction } from './types';
import { executeDecidedDispatch, executeHumanDispatch, reserveDecidedDispatch, reserveHumanDispatch } from './human-dispatch';
import { isParkableWriteFailure, unresolvedIdentityReason, writeFailureReason } from './reply-write-failure';

/** Thrown when account deletion deactivates (or removes) the channel mid-run. */
export class ChannelDeactivatedError extends Error {}

/**
 * Re-checks that the channel is still active before durable writes and YouTube
 * enforcement. Account deletion commits `active = 0` without waiting for an
 * in-flight run, so the run must stop at the next boundary instead of writing
 * rows or moderating comments for a deleted account.
 */
export type ChannelIdentity = Pick<typeof channels.$inferSelect, 'userId' | 'refreshTokenEnc'> & { leaseExpiresAt?: string | null };
type ChannelGuardHandle = Pick<typeof db, 'update'>;
type ProtectionTransaction = Pick<typeof db, 'select' | 'update' | 'insert'>;
type OutstandingState = 'pending' | 'dispatched' | 'cancelling';
/** One run's reply bookkeeping: which action comments are replies, and how many reply rows it parked. */
interface ReplyIsolation {
	replyIds: ReadonlySet<string>;
	parked: number;
}

/**
 * Atomically claims a short-lived channel write boundary. The no-op UPDATE is
 * deliberately the first transaction operation: a SELECT-only check on
 * SQLite's deferred transaction can race account deletion before the next
 * INSERT/UPDATE. The connector identity predicate also invalidates a run when
 * account deletion detaches a shared-team channel without pausing it.
 */
export async function assertChannelActive(
	channelId: string,
	handle: ChannelGuardHandle = db,
	expected?: ChannelIdentity
): Promise<void> {
	const ownership = expected
		? expected.userId === null ? isNull(channels.userId) : eq(channels.userId, expected.userId)
		: undefined;
	const guarded = await handle
		.update(channels)
		.set({ active: sql`${channels.active}` })
		.where(and(
			eq(channels.id, channelId),
			eq(channels.active, 1),
			ownership,
			expected ? eq(channels.refreshTokenEnc, expected.refreshTokenEnc) : undefined
		))
		.returning({ id: channels.id });
	if (!guarded.length) throw new ChannelDeactivatedError(`channel deactivated mid-run: ${channelId}`);
}

function validAction(action: string): YoutubeAction {
	if (action === 'hold' || action === 'reject' || action === 'delete' || action === 'ban') return action;
	throw new Error(`moderation action is invalid: ${action}`);
}

function outstandingAction(action: typeof moderationActions.$inferSelect): OutstandingAction {
	// Stryker disable next-line ConditionalExpression, BlockStatement: equivalent — the only caller queries with inArray(state, ['pending','dispatched','cancelling']), so no other state can reach this guard
	if (action.state !== 'pending' && action.state !== 'dispatched' && action.state !== 'cancelling') {
		// Stryker disable next-line StringLiteral: equivalent — unreachable for the same reason as the guard above
		throw new Error(`moderation action ${action.commentId} has invalid outstanding state: ${action.state}`);
	}
	return { ...action, action: validAction(action.action), state: action.state };
}

function updateActionStates(
	transaction: ChannelGuardHandle,
	actions: OutstandingAction[],
	set: { state: 'dispatched' | 'superseded' | 'completed'; lastAttemptAt?: string },
	fromStates: OutstandingState[] = ['pending', 'dispatched', 'cancelling']
) {
	// Transitions only ever move outstanding rows: a terminal state must never
	// be rewritten by a stale run (completed→superseded) nor claimed by a row a
	// concurrent decider already finished. The predecessor predicate makes
	// every transition conditional on the row still being in flight.
	return transaction
		.update(moderationActions)
		.set(set)
		.where(and(
			inArray(moderationActions.commentId, actions.map((action) => action.commentId)),
			inArray(moderationActions.state, fromStates)
		));
}

/**
 * Transitions outstanding action rows inside the channel-guard transaction.
 * The 'dispatched' transition stamps lastAttemptAt; terminal transitions
 * leave attempt bookkeeping untouched.
 */
async function transitionActions(
	actions: OutstandingAction[],
	set: { state: 'dispatched' | 'superseded'; lastAttemptAt?: string },
	expected?: ChannelIdentity,
	fromStates?: OutstandingState[]
) {
	// Stryker disable next-line ConditionalExpression: equivalent — removing the guard makes an empty batch run a no-op update; observably identical (dispatch callers always pass ≥1, markSuperseded passes an empty partition)
	if (!actions.length) return;
	await db.transaction(async (transaction) => {
		await assertChannelActive(actions[0].channelId, transaction, expected);
		await updateActionStates(transaction, actions, set, fromStates);
	});
}

function markDispatched(actions: OutstandingAction[], expected?: ChannelIdentity) {
	return transitionActions(actions, { state: 'dispatched', lastAttemptAt: new Date().toISOString() }, expected);
}

async function claimPendingActions(actions: OutstandingAction[], expected?: ChannelIdentity): Promise<Set<string>> {
	if (!actions.length) return new Set();
	return db.transaction(async (transaction) => {
		await assertChannelActive(actions[0].channelId, transaction, expected);
		const claimed = await transaction
			.update(moderationActions)
			.set({ state: 'dispatched' })
			.where(and(
				inArray(moderationActions.commentId, actions.map((action) => action.commentId)),
				eq(moderationActions.state, 'pending')
			))
			.returning({ commentId: moderationActions.commentId });
		return new Set(claimed.map((row) => row.commentId));
	});
}

/**
 * A human decision supersedes a staged 'hold' it raced with: the queue claims
 * the comment (status leaves 'pending'), so the hold must never be applied
 * after the fact. 'superseded' is a terminal state — no completion audit row,
 * because the hold never reached YouTube (the 'queue' row already records why
 * the comment was ever queued).
 *
 * The comment status is re-read INSIDE this transaction: partitionHolds ran
 * earlier without a lock, and a failed human action can restore the comment
 * to 'pending' in between — superseding then would strand it (public on
 * YouTube while the queue calls it held, nothing retrying the hold).
 */
async function markSuperseded(actions: OutstandingAction[], expected?: ChannelIdentity) {
	if (!actions.length) return;
	await db.transaction(async (transaction) => {
		await assertChannelActive(actions[0].channelId, transaction, expected);
		const rows = await transaction
			.select({ id: comments.id, status: comments.status })
			.from(comments)
			.where(inArray(comments.id, actions.map((action) => action.commentId)))
			.all();
		const decided = new Set(
			rows.filter((row) => row.status !== 'pending' && row.status !== 'held').map((row) => row.id)
		);
		const still = actions.filter((action) => decided.has(action.commentId));
		if (still.length) await updateActionStates(transaction, still, { state: 'superseded' });
	});
}

/**
 * Splits a hold batch into actions that still apply and ones a human decision
 * already superseded. 'pending' means the comment still waits for review and
 * 'held' a rule's standing hold — both still want the remote hold. Anything
 * else (approved/rejected/deleted by a human or rule, a restore in flight, or
 * a comment row gone) means the comment's fate is decided: holding it now
 * would re-hide a comment a human already judged.
 */
async function partitionHolds(actions: OutstandingAction[]): Promise<{ applicable: OutstandingAction[]; superseded: OutstandingAction[] }> {
	const rows = await db
		.select({ id: comments.id, status: comments.status })
		.from(comments)
		.where(inArray(comments.id, actions.map((action) => action.commentId)))
		.all();
	const statusById = new Map(rows.map((row) => [row.id, row.status]));
	const applicable: OutstandingAction[] = [];
	const superseded: OutstandingAction[] = [];
	for (const action of actions) {
		const status = statusById.get(action.commentId);
		if (status === 'pending' || status === 'held') applicable.push(action);
		else superseded.push(action);
	}
	return { applicable, superseded };
}

/**
 * A hold's remote 'heldForReview' state must not outlive the comment's local
 * decision: a dispatched write can land after a rescan approval or a human
 * action already committed (codex), leaving YouTube hiding a comment local
 * data calls approved — with the row terminal, nothing would reconcile it.
 * Before a hold goes terminal, re-apply the decided state: 'approved' →
 * publish, 'rejected' → reject, 'deleted' → delete. 'pending'/'held' still
 * want the hold and 'restoring' is reconverged by the reconcile sweep
 * replaying the recorded human intent, so neither needs a write here.
 *
 * Returns the comment ids safe to terminalize. A failed corrective write or
 * a missing comment row keeps its action outstanding so the next sweep
 * retries instead of recording a terminal state over diverged remote truth.
 */
const DECIDED_INTENT: Record<string, 'approve' | 'reject' | 'delete'> = {
	approved: 'approve',
	rejected: 'reject',
	deleted: 'delete'
};

/** The remote outcome each queued action drives toward. */
const ACTION_OUTCOME: Record<YoutubeAction, 'held' | 'rejected' | 'deleted'> = {
	hold: 'held',
	reject: 'rejected',
	ban: 'rejected',
	delete: 'deleted'
};

/**
 * Comment statuses carrying their own remote truth: every decided status a
 * corrective write can re-assert (DECIDED_INTENT) plus 'restoring', which
 * the human flow owns end-to-end. A resolved action write whose outcome
 * conflicts with one of these cannot prove its ordering against the
 * decision's own write — the row must stay outstanding so the next sweep's
 * corrective write lands LAST. 'pending'/'held' still want the queued
 * action's outcome and a missing row has nothing to converge, so neither
 * contests completion.
 */
const CONTESTED_STATUSES = new Set(['approved', 'rejected', 'deleted', 'restoring']);

/** The decided intent a comment's current status re-asserts, if any. */
function decidedIntentFor(status: string | undefined, mayHaveLanded: boolean): 'approve' | 'reject' | 'delete' | undefined {
	return status === undefined || !mayHaveLanded ? undefined : DECIDED_INTENT[status];
}

async function convergeHolds(
	actions: OutstandingAction[],
	accessToken: string,
	deadline: number | undefined,
	expected?: ChannelIdentity,
	applied = false
): Promise<Set<string>> {
	const converged = new Set<string>();
	if (!actions.length) return converged;
	const rows = await db
		.select({ id: comments.id, status: comments.status })
		.from(comments)
		.where(inArray(comments.id, actions.map((action) => action.commentId)))
		.all();
	const statusById = new Map(rows.map((row) => [row.id, row.status]));
	for (const action of actions) {
		const status = statusById.get(action.commentId);
		// A row that was only ever 'pending' never reached YouTube — the
		// deciding path already wrote remotely, so nothing needs re-applying.
		const intent = decidedIntentFor(status, applied || action.state !== 'pending');
		if (!intent) {
			// 'restoring' belongs to the human flow: reconcile replays the
			// recorded intent and finalizeHumanIntent commits the decided
			// status AND terminalizes this row. Converging here would mark it
			// done while our remote write can still lose the ordering race
			// with the human's — nothing would repair that (codex).
			if (status !== undefined && status !== 'restoring') converged.add(action.commentId);
			continue;
		}
		try {
			if (await convergeOneHold(action, status, intent, accessToken, deadline, expected)) converged.add(action.commentId);
		} catch (error) {
			if (error instanceof DeadlineExceededError || error instanceof ChannelDeactivatedError) throw error;
			// Loud per-item failure (I1): the row stays outstanding so a later
			// sweep re-attempts the corrective write.
			console.warn('remote convergence failed for comment %s (status %s)', action.commentId, status, error);
		}
	}
	return converged;
}

/**
 * Applies one corrective write and proves its ordering: the comment's local
 * status is re-read after the remote call because a concurrent decider moving
 * it mid-write makes ordering unprovable (codex).
 *
 * @returns `true` when the action's comment converged to its real outcome.
 */
async function convergeOneHold(
	action: OutstandingAction,
	status: string | undefined,
	intent: 'approve' | 'reject' | 'delete',
	accessToken: string,
	deadline: number | undefined,
	expected?: ChannelIdentity
): Promise<boolean> {
	await assertChannelActive(action.channelId, db, expected);
	if (status === undefined) return false;
	const dispatch = await reserveDecidedDispatch(action.channelId, action.commentId, status, expected);
	if (!dispatch) return false;
	const outcome = await executeDecidedDispatch(dispatch, intent, accessToken, expected, deadline);
	if (outcome === 'missing' && intent !== 'delete') {
		// The corrective write 404'd: YouTube has no comment to publish
		// or reject — a dispatched delete already landed (or the owner
		// removed it) before this verdict. 'approved'/'rejected' can
		// never be true remotely, so the local row converges to the
		// REAL outcome ('deleted') instead of superseding the action
		// over a local-approved/remote-deleted lie (codex). The
		// status guard keeps a mid-flight 'restoring' claim owned by
		// the human flow — no match leaves the action outstanding.
		const flipped = await db
			.update(comments)
			.set({ status: 'deleted' })
			.where(and(eq(comments.id, action.commentId), inArray(comments.status, ['approved', 'rejected'])))
			.returning({ id: comments.id });
		return flipped.length > 0;
	}
	// The corrective write landed — but the status this loop read was
	// taken BEFORE it. A concurrent decider moving the comment while
	// the write was in flight (a 'restoring' claim, or a rescan's fresh
	// verdict) makes its ordering unprovable: terminalizing here leaves
	// remote truth diverged with nothing outstanding to reconcile it
	// (codex). A changed status keeps the row 'cancelling' so the next
	// sweep converges the CURRENT decision; a vanished row has nothing
	// left to protect, so it still converges.
	const current = await db
		.select({ status: comments.status })
		.from(comments)
		.where(inArray(comments.id, [action.commentId]))
		.all();
	if (current[0] !== undefined && current[0].status !== status) {
		console.warn(
			'convergence for comment %s superseded mid-write (status %s → %s) — action stays outstanding',
			action.commentId,
			status,
			current[0].status
		);
		return false;
	}
	return true;
}

async function completeActions(actions: OutstandingAction[], expected?: ChannelIdentity): Promise<number> {
	// Stryker disable next-line ConditionalExpression: equivalent — all callers pass a non-empty array (applied batches or individually missing comments)
	if (!actions.length) return 0;
	let completed = 0;
	await db.transaction(async (transaction) => {
		await assertChannelActive(actions[0].channelId, transaction, expected);
		// The remote write resolved — but a comment whose local decision moved
		// while it was in flight makes ordering unprovable: the write may land
		// remotely AFTER the decision's own write. Completing the row would
		// record a terminal state over potentially diverged remote truth —
		// keep it 'cancelling' so the next sweep's corrective write lands
		// last (codex).
		const statuses = new Map(
			(await transaction
				.select({ id: comments.id, status: comments.status })
				.from(comments)
				.where(inArray(comments.id, actions.map((action) => action.commentId)))
				.all()).map((row) => [row.id, row.status] as const)
		);
		const matching = actions.filter((action) => {
			const status = statuses.get(action.commentId);
			return status === undefined || !CONTESTED_STATUSES.has(status) || status === ACTION_OUTCOME[action.action];
		});
		const contested = actions.filter((action) => !matching.includes(action));
		// Audit only rows this transaction actually completed: a concurrent
		// decider may have superseded one between the remote call and now —
		// writing its 'hold'/'reject' audit row would record a remote action
		// that never landed.
		const transitioned = matching.length
			? await transaction
					.update(moderationActions)
					.set({ state: 'completed' })
					.where(and(
						inArray(moderationActions.commentId, matching.map((action) => action.commentId)),
						inArray(moderationActions.state, ['pending', 'dispatched', 'cancelling'])
					))
					.returning({ commentId: moderationActions.commentId })
			: [];
		if (contested.length) {
			await transaction
				.update(moderationActions)
				.set({ state: 'cancelling' })
				.where(and(
					inArray(moderationActions.commentId, contested.map((action) => action.commentId)),
					inArray(moderationActions.state, ['pending', 'dispatched', 'cancelling'])
				));
		}
		const done = new Set(transitioned.map((row) => row.commentId));
		const finished = actions.filter((action) => done.has(action.commentId));
		completed = transitioned.length;
		if (!finished.length) return;
		await transaction.insert(auditLog).values(finished.map((action) => ({
			channelId: action.channelId,
			commentId: action.commentId,
			action: action.action,
			reason: action.reason,
			actor: 'system',
			// Staged at decision time (rows predating migration 0021, or erased
			// by the retention sweep, carry NULL — written through as NULL).
			authorHandle: action.authorHandle ?? null,
			createdAt: new Date().toISOString()
		})));
	});
	return completed;
}

function warnMissingComment(commentId: string, action: string): void {
	console.warn(`comment ${commentId} no longer exists on YouTube — completing ${action}`);
}

async function completeMissingAction(action: OutstandingAction, expected?: ChannelIdentity): Promise<void> {
	warnMissingComment(action.commentId, action.action);
	await completeActions([action], expected);
}

async function applyOneModerationAction(
	action: OutstandingAction,
	status: 'heldForReview' | 'rejected',
	banAuthor: boolean,
	accessToken: string,
	deadline: number | undefined,
	isolation: ReplyIsolation,
	expected?: ChannelIdentity
): Promise<boolean> {
	assertBeforeDeadline(deadline);
	await assertChannelActive(action.channelId, db, expected);
	try {
		await setModerationStatus([action.commentId], status, banAuthor, accessToken, deadline);
	} catch (error) {
		if (!(error instanceof CommentNotFoundError)) {
			await parkOrRethrow([action], error, isolation, expected);
			return false;
		}
		await completeMissingAction(action, expected);
		return false;
	}
	if (status === 'heldForReview') {
		const converged = await convergeHolds([action], accessToken, deadline, expected, true);
		// The remote write landed but the row stays outstanding (a failed
		// corrective write or a restoring claim) — it is not "acted" until a
		// later sweep terminalizes it (codex).
		if (!converged.has(action.commentId)) return false;
	}
	return (await completeActions([action], expected)) > 0;
}

async function applyModerationAction(
	actions: OutstandingAction[],
	status: 'heldForReview' | 'rejected',
	banAuthor: boolean,
	accessToken: string,
	deadline: number | undefined,
	isolation: ReplyIsolation,
	expected?: ChannelIdentity
): Promise<number> {
	let acted = 0;
	for (let index = 0; index < actions.length; index += YOUTUBE_ID_BATCH_SIZE) {
		const batch = actions.slice(index, index + YOUTUBE_ID_BATCH_SIZE);
		await markDispatched(batch, expected);
		assertBeforeDeadline(deadline);
		await assertChannelActive(batch[0].channelId, db, expected);
		// A hold stays provisional until applied: a human decision recorded in
		// comments wins this database-only race before the YouTube write.
		const { applicable, superseded } = status === 'heldForReview'
			? await partitionHolds(batch)
			: { applicable: batch, superseded: [] };
		// A superseded hold may have been dispatched before a crash and already
		// landed remotely — converge the decided state before terminalizing.
		const releasable = await convergeHolds(superseded, accessToken, deadline, expected);
		await markSuperseded(superseded.filter((action) => releasable.has(action.commentId)), expected);
		if (!applicable.length) continue;
		acted += await applyModerationBatch(applicable, status, banAuthor, accessToken, deadline, isolation, expected);
	}
	return acted;
}

/**
 * Parks reply action rows whose write was refused or never sent. A parked row
 * is 'failed' and is never retried automatically; its comment returns to the
 * review queue, and one audit row names the failure. Only rows this transaction
 * moves are audited and counted, so a concurrent human decision never produces
 * a phantom row.
 */
async function parkReplyRows(
	actions: OutstandingAction[],
	reasonFor: (action: OutstandingAction) => string,
	isolation: ReplyIsolation,
	expected?: ChannelIdentity
): Promise<void> {
	if (!actions.length) return;
	const channelId = actions[0].channelId;
	const byId = new Map(actions.map((action) => [action.commentId, action]));
	const now = new Date().toISOString();
	const parkedIds = await db.transaction(async (transaction) => {
		await assertChannelActive(channelId, transaction, expected);
		const moved = await transaction
			.update(moderationActions)
			.set({ state: 'failed', lastAttemptAt: now })
			.where(and(inArray(moderationActions.commentId, [...byId.keys()]), eq(moderationActions.state, 'dispatched')))
			.returning({ commentId: moderationActions.commentId });
		const ids = moved.map((row) => row.commentId);
		if (!ids.length) return ids;
		// Back in the review queue: a decided status would hide the failed write from the owner. A human claim keeps its comment.
		await transaction
			.update(comments)
			.set({ status: 'pending', decidedBy: 'none', matchedRuleId: null, aiScore: null })
			.where(and(
				inArray(comments.id, ids),
				eq(comments.channelId, channelId),
				ne(comments.status, 'restoring'),
				isNull(comments.humanDispatchToken),
				isNull(comments.humanDispatchState)
			));
		await transaction.insert(auditLog).values(ids.map((commentId) => ({
			channelId,
			commentId,
			action: 'failed',
			reason: reasonFor(byId.get(commentId) as OutstandingAction),
			actor: 'system',
			authorHandle: null,
			createdAt: now
		})));
		return ids;
	});
	isolation.parked += parkedIds.length;
}

/**
 * A write failed for a batch of action rows. Reply rows are parked, and the
 * failure is logged with the channel, the comments and the status. Everything
 * else rethrows exactly as before: top-level rows, quota and throttling, auth,
 * deadline, deactivation and database errors. Batches are homogeneous by
 * construction, so a reply batch is parked whole and never mixed with top-level rows.
 */
async function parkOrRethrow(actions: OutstandingAction[], error: unknown, isolation: ReplyIsolation, expected?: ChannelIdentity): Promise<void> {
	if (!actions.every((action) => isolation.replyIds.has(action.commentId)) || !isParkableWriteFailure(error)) throw error;
	const verb = actions[0].action;
	console.error('reply %s write failed on channel %s for comment(s) %s', verb, actions[0].channelId, actions.map((action) => action.commentId).join(','), error);
	await parkReplyRows(actions, () => writeFailureReason(verb, error), isolation, expected);
}

/**
 * Applies one batched YouTube moderation write, then terminalizes the rows
 * whose outcome is provable. A batch 404 falls back to per-action handling;
 * a hold write is provisional until its post-write convergence check proves
 * no human decision landed mid-flight.
 */
async function applyModerationBatch(
	applicable: OutstandingAction[],
	status: 'heldForReview' | 'rejected',
	banAuthor: boolean,
	accessToken: string,
	deadline: number | undefined,
	isolation: ReplyIsolation,
	expected?: ChannelIdentity
): Promise<number> {
	try {
		await setModerationStatus(applicable.map((action) => action.commentId), status, banAuthor, accessToken, deadline);
	} catch (error) {
		if (!(error instanceof CommentNotFoundError)) {
			await parkOrRethrow(applicable, error, isolation, expected);
			return 0;
		}
		if (applicable.length === 1) {
			await completeMissingAction(applicable[0], expected);
			return 0;
		}
		let acted = 0;
		for (const action of applicable) {
			if (await applyOneModerationAction(action, status, banAuthor, accessToken, deadline, isolation, expected)) acted += 1;
		}
		return acted;
	}
	// The hold write resolved — but a human decision committed while it was
	// in flight needs its state written last, or the late hold wins remotely.
	const finished = status === 'heldForReview'
		? await convergeHolds(applicable, accessToken, deadline, expected, true)
		: new Set(applicable.map((action) => action.commentId));
	// Count only rows this run actually terminalized — a hold whose
	// corrective write failed stays outstanding and counts when a later
	// sweep completes it (codex).
	return completeActions(applicable.filter((action) => finished.has(action.commentId)), expected);
}

type ProtectionVerdict = { kind: 'keep' } | { kind: 'unsent' } | { kind: 'decide'; handle: string | undefined };

// Rows per audit insert: 7 bound values each keeps one statement far below SQLite's 32766-variable limit.
const PROTECTION_AUDIT_ROWS_PER_INSERT = 1000;

/** What the protection guard does with one action. Reads nothing, so the guard's statement count does not grow with the backlog. */
function protectionVerdict(
	action: OutstandingAction,
	authors: Map<string, string>,
	protection: ProtectedIdentities,
	replyIds: ReadonlySet<string>
): ProtectionVerdict {
	if (action.state === 'cancelling' || action.action === 'hold') return { kind: 'keep' };
	const author = authors.get(action.commentId);
	const handle = author ? protection.byChannelId.get(author) : undefined;
	const uncertain = protection.unresolved || !author;
	if (!handle && !uncertain) return { kind: 'keep' };
	if (!handle && uncertain && action.state === 'dispatched') {
		// A dispatched reply cannot be downgraded and must not be written: it is parked once the guard commits. Top-level rows still throw.
		if (!replyIds.has(action.commentId)) throw new Error('Protected identity is unavailable for a dispatched action; destructive retry deferred');
		return { kind: 'unsent' };
	}
	return { kind: 'decide', handle };
}

type ProtectionDecision = { action: OutstandingAction; handle: string | undefined };

/** One action-row update per (protected or unresolved, state) group; returns the comment ids whose row changed. */
async function supersedeProtectedRows(decisions: ProtectionDecision[], channelId: string, transaction: ProtectionTransaction): Promise<Set<string>> {
	const groups = new Map<string, { protectedHandle: boolean; state: OutstandingAction['state']; ids: string[] }>();
	for (const { action, handle } of decisions) {
		const key = `${Boolean(handle)}:${action.state}`;
		const group = groups.get(key) ?? { protectedHandle: Boolean(handle), state: action.state, ids: [] };
		group.ids.push(action.commentId);
		groups.set(key, group);
	}
	const changed = new Set<string>();
	// Sequential by design: every statement runs on the one open transaction.
	for (const { protectedHandle, state, ids } of groups.values()) {
		const updated = await transaction.update(moderationActions)
			.set(protectedHandle ? {state:state === 'dispatched' ? 'cancelling' : 'superseded'} : {action:'hold', reason:'protected identity unresolved', authorHandle:null})
			.where(and(inArray(moderationActions.commentId, ids), eq(moderationActions.channelId, channelId), eq(moderationActions.state, state)))
			.returning({id:moderationActions.commentId});
		for (const row of updated) changed.add(row.id);
	}
	return changed;
}

/** Writes the comment statuses and audit rows for the decisions whose action row changed. */
async function recordProtectionOutcomes(applied: ProtectionDecision[], channelId: string, transaction: ProtectionTransaction): Promise<void> {
	for (const protectedHandle of [true, false]) {
		const ids = applied.filter(({ handle }) => Boolean(handle) === protectedHandle).map(({ action }) => action.commentId);
		if (!ids.length) continue;
		await transaction.update(comments).set({status:protectedHandle ? 'approved':'pending', decidedBy:protectedHandle ? 'allowlist':'none', matchedRuleId:null, aiScore:null})
			.where(and(inArray(comments.id, ids), eq(comments.channelId, channelId)));
	}
	const createdAt = new Date().toISOString();
	const audits = applied.map(({ action, handle }) => ({
		channelId, commentId:action.commentId, action:handle ? 'approve':'queue', reason:handle ? 'protected handle' : 'protected identity unresolved', actor:'system', authorHandle:handle ?? null, createdAt
	}));
	for (let index = 0; index < audits.length; index += PROTECTION_AUDIT_ROWS_PER_INSERT) {
		await transaction.insert(auditLog).values(audits.slice(index, index + PROTECTION_AUDIT_ROWS_PER_INSERT));
	}
}

/** Applies every protection decision with one comment read and one write per kind of change.
 * Returns the downgraded hold for each unresolved action whose row changed; every other decided action is dropped. */
async function applyProtectionDecisions(
	decisions: ProtectionDecision[], channelId: string, transaction: ProtectionTransaction
): Promise<Map<string, OutstandingAction>> {
	const holds = new Map<string, OutstandingAction>();
	if (!decisions.length) return holds;
	const current = await transaction.select().from(comments)
		.where(and(inArray(comments.id, decisions.map(({ action }) => action.commentId)), eq(comments.channelId, channelId))).all();
	const rows = new Map(current.map((row) => [row.id, row]));
	// Human dispatch owns terminalization; retaining its row preserves reconciliation evidence.
	const eligible = decisions.filter(({ action }) => {
		const row = rows.get(action.commentId);
		return row && !hasHumanClaim(row) && row.decidedBy !== 'human';
	});
	const changed = await supersedeProtectedRows(eligible, channelId, transaction);
	const applied = eligible.filter(({ action }) => changed.has(action.commentId));
	await recordProtectionOutcomes(applied, channelId, transaction);
	for (const { action, handle } of applied) {
		if (!handle) holds.set(action.commentId, {...action, action:'hold', reason:'protected identity unresolved', authorHandle:null});
	}
	return holds;
}

/** Revalidate pending destructive intents against current protection before claiming them.
 * Provider IDs are fetched outside the transaction and discarded after this sweep. */
async function guardPendingProtection(actions: OutstandingAction[], accessToken: string, deadline: number | undefined, isolation: ReplyIsolation, expected?: ChannelIdentity, previous?: ProtectedIdentities): Promise<OutstandingAction[]> {
	const pending = actions.filter(action => action.state !== 'cancelling' && action.action !== 'hold');
	if (!pending.length) return actions;
	const channelId = pending[0].channelId;
	const configured = await loadProtectedIdentities(channelId);
	const authors = configured.configured ? await fetchCommentAuthorIds(pending.map(action => action.commentId), accessToken, deadline) : new Map<string,string>();
	const authorIds = [...authors.values()];
	const covered = previous?.observedAuthorIds && authorIds.every(id => previous.observedAuthorIds?.has(id));
	const handles = configured.configured && !covered ? await fetchAuthorHandles(authorIds, accessToken, deadline) : new Map<string, string>();
	const snapshot = covered ? previous : await loadProtectedAuthors(channelId, db, authorIds, handles, handle => resolveHandleChannelId(handle, accessToken, deadline), previous);
	const unsent: OutstandingAction[] = [];
	const result = await db.transaction(async transaction => {
		await assertChannelActive(channelId, transaction, expected);
		const protection = await loadProtectedIdentities(channelId, transaction, undefined, snapshot);
		if (!protection.configured) return actions;
		const verdicts = actions.map((action) => ({ action, verdict: protectionVerdict(action, authors, protection, isolation.replyIds) }));
		const decisions = verdicts.flatMap(({ action, verdict }) => verdict.kind === 'decide' ? [{ action, handle: verdict.handle }] : []);
		const holds = await applyProtectionDecisions(decisions, channelId, transaction);
		const kept: OutstandingAction[] = [];
		for (const { action, verdict } of verdicts) {
			if (verdict.kind === 'keep') kept.push(action);
			else if (verdict.kind === 'unsent') unsent.push(action);
			else {
				const hold = holds.get(action.commentId);
				if (hold) kept.push(hold);
			}
		}
		return kept;
	});
	// Parked only after the guard commits: a rolled-back guard leaves these rows dispatched for the next run.
	await parkReplyRows(unsent, (action) => unresolvedIdentityReason(action.action), isolation, expected);
	return result;
}

async function applyYoutubeActions(
	actions: OutstandingAction[],
	accessToken: string,
	deadline: number | undefined,
	isolation: ReplyIsolation,
	expected?: ChannelIdentity
): Promise<number> {
	let acted = 0;
	// Top-level rows go first, then reply rows, and the two never share a YouTube request: a refused reply write must not fail its top-level neighbours.
	for (const reply of [false, true]) {
		const selected = (action: YoutubeAction) => actions.filter((item) => item.action === action && isolation.replyIds.has(item.commentId) === reply);
		acted += await applyModerationAction(selected('hold'), 'heldForReview', false, accessToken, deadline, isolation, expected);
		acted += await applyModerationAction(selected('reject'), 'rejected', false, accessToken, deadline, isolation, expected);
		acted += await applyModerationAction(selected('ban'), 'rejected', true, accessToken, deadline, isolation, expected);
		acted += await applyDeletes(selected('delete'), accessToken, deadline, isolation, expected);
	}
	return acted;
}

/** Dispatches, deletes, and completes a batch of delete actions (I3/I4-safe). */
async function applyDeletes(actions: OutstandingAction[], accessToken: string, deadline: number | undefined, isolation: ReplyIsolation, expected?: ChannelIdentity): Promise<number> {
	let acted = 0;
	for (const action of actions) {
		await markDispatched([action], expected);
		assertBeforeDeadline(deadline);
		await assertChannelActive(action.channelId, db, expected);
		try {
			await deleteComment(action.commentId, accessToken, deadline);
		} catch (error) {
			await parkOrRethrow([action], error, isolation, expected);
			continue;
		}
		acted += await completeActions([action], expected);
	}
	return acted;
}

/**
 * The pending rows this run may claim. Reply holds, rejects and bans go out in batches of 50, so a run claims at most
 * REPLY_WRITE_RESERVE_UNITS of them, and at most REPLY_DELETE_CAP_PER_TICK reply deletes. With reply moderation off or a
 * quota refusal today, no reply row is claimed: it stays pending for a later run. Top-level rows pass through.
 */
async function admitReplyWrites(channelId: string, pending: OutstandingAction[], replyIds: ReadonlySet<string>): Promise<OutstandingAction[]> {
	if (!pending.some((action) => replyIds.has(action.commentId))) return pending;
	const now = Date.now();
	// Staged before the owner turned reply moderation off: those replies stay pending, and no reply is written.
	const channel = await db.select({ since: channels.moderateRepliesSince }).from(channels).where(eq(channels.id, channelId)).get();
	const open = Boolean(channel?.since) && !(await readQuotaExhaustedToday(db, now));
	let batchRows = REPLY_WRITE_RESERVE_UNITS; // two setModerationStatus calls of up to 50 ids each
	let deleteRows = open ? REPLY_DELETE_CAP_PER_TICK : 0;
	const admitted: OutstandingAction[] = [];
	for (const action of pending) {
		if (!replyIds.has(action.commentId)) {
			admitted.push(action);
		} else if (action.action === 'delete') {
			if (deleteRows > 0) {
				deleteRows -= 1;
				admitted.push(action);
			}
		} else if (open && batchRows > 0) {
			batchRows -= 1;
			admitted.push(action);
		}
	}
	return admitted;
}

async function processOutstandingActions(channelId: string, accessToken: string, deadline?: number, expected?: ChannelIdentity, protection?: ProtectedIdentities): Promise<{ acted: number; replyActionFailures: number }> {
	const actions = (await db
		.select()
		.from(moderationActions)
		.where(and(
			eq(moderationActions.channelId, channelId),
			inArray(moderationActions.state, ['pending', 'dispatched', 'cancelling'])
		))
		.all()).map(outstandingAction);
	// Human claims and unresolved corrective writes own their comment.
	// A rescan may change its local status, but no newer staged enforcement
	// can bypass the durable reservation while an older write may land.
	// One read of the actions' comments serves both checks: the restoring/dispatch-owned state, and
	// whether each action is a reply (a non-empty parent_id). It keeps the same number of reads as before.
	const actionComments = actions.length
		? await db
				.select({ id: comments.id, parentId: comments.parentId, status: comments.status, humanDispatchToken: comments.humanDispatchToken, humanDispatchState: comments.humanDispatchState })
				.from(comments)
				.where(and(eq(comments.channelId, channelId), inArray(comments.id, actions.map((action) => action.commentId))))
				.all()
		: [];
	const restoring = new Set(actionComments
		.filter((row) => row.status === 'restoring' || Boolean(row.humanDispatchToken) || Boolean(row.humanDispatchState))
		.map((row) => row.id));
	const isolation: ReplyIsolation = { replyIds: new Set(actionComments.filter((row) => Boolean(row.parentId)).map((row) => row.id)), parked: 0 };
	const cancelling = actions.filter((action) => action.state === 'cancelling' && !restoring.has(action.commentId));
	// A cancelled action may already be live on YouTube — holds AND
	// reject/ban/delete alike: converge the remote state (re-write the
	// comment's decided status) before the row goes terminal, or a
	// rescan-approved comment stays hidden with nothing reconciling it
	// (codex).
	const convergedCancels = await convergeHolds(cancelling, accessToken, deadline, expected);
	const releasable = cancelling.filter((action) => convergedCancels.has(action.commentId));
	await transitionActions(releasable, { state: 'superseded' }, expected, ['cancelling']);
	// Stryker disable next-line MethodExpression, ConditionalExpression: equivalent — claimPendingActions' SQL still guards eq(state, 'pending'), so handing it dispatched rows too claims nothing extra
	let guarded: OutstandingAction[];
	let protectionFailure: unknown = null;
	try {
		guarded = await guardPendingProtection(actions.filter(action => !restoring.has(action.commentId)), accessToken, deadline, isolation, expected, protection);
	} catch (error) {
		if (error instanceof DeadlineExceededError || error instanceof ChannelDeactivatedError) throw error;
		console.warn('protection revalidation failed; only non-destructive holds will be attempted');
		protectionFailure = error;
		guarded = actions.filter(action => action.action === 'hold' && !restoring.has(action.commentId));
	}
	const admitted = await admitReplyWrites(channelId, guarded.filter((action) => action.state === 'pending' && !restoring.has(action.commentId)), isolation.replyIds);
	const claimed = await claimPendingActions(admitted, expected);
	// Stryker disable next-line ArrayDeclaration: equivalent — applyYoutubeActions selects entries by their action field, so a foreign element in the array is never selected
	const ready: OutstandingAction[] = [];
	for (const action of guarded) {
		if (restoring.has(action.commentId)) continue;
		if (action.state === 'dispatched') {
			ready.push(action);
			continue;
		}
		if (action.state === 'pending') {
			// Only actions this run claimed may be applied; an empty claim means a
			// concurrent run owns the action, so skip it to avoid duplicate
			// enforcement. The in-memory 'pending' is kept: convergeHolds reads it
			// to know the row never reached YouTube before this run.
			if (claimed.has(action.commentId)) ready.push(action);
		}
	}
	const acted = await applyYoutubeActions(ready, accessToken, deadline, isolation, expected);
	if (protectionFailure) throw protectionFailure;
	return { acted, replyActionFailures: isolation.parked };
}

/**
 * The local status committed after applying a human intent. 'restore' is the
 * audit-log undo verb. Unknown actions return null rather than guessing.
 */
export function humanFinalStatus(action: string): 'approved' | 'deleted' | 'rejected' | null {
	if (action === 'approve' || action === 'restore') return 'approved';
	if (action === 'delete') return 'deleted';
	if (action === 'reject' || action === 'ban') return 'rejected';
	return null;
}

/**
 * Applies one idempotent YouTube write for a recorded human intent.
 * 'missing' means YouTube reports the comment gone — a publish/reject
 * corrective can never land, so the real remote outcome is 'deleted'
 * whatever the intent asked. Callers converge or finalize THAT truth
 * rather than stamping the requested status over a remote deletion
 * (codex).
 */
export async function applyHumanIntent(
	commentId: string,
	action: string,
	accessToken: string,
	deadline?: number
): Promise<'applied' | 'missing'> {
	if (!humanFinalStatus(action)) throw new Error(`unsupported human intent '${action}'`);
	try { assertBeforeDeadline(deadline); } catch (cause) { throw new RequestNotSentError(cause); }
	try {
		if (action === 'approve' || action === 'restore') {
			await setModerationStatus([commentId], 'published', false, accessToken, deadline, true);
		} else if (action === 'reject' || action === 'ban') {
			await setModerationStatus([commentId], 'rejected', action === 'ban', accessToken, deadline, true);
		} else {
			await deleteComment(commentId, accessToken, deadline, true);
		}
	} catch (error) {
		if (!(error instanceof CommentNotFoundError)) throw error;
		warnMissingComment(commentId, action);
		return 'missing';
	}
	return 'applied';
}

/**
 * Commits the local result of a human intent in ONE transaction: the final
 * comment status is guarded on 'restoring' and the exact intent ID, and every outstanding action row
 * for the comment is resolved by whether its remote outcome AGREES with the
 * human's. A dispatched row whose outcome equals the final status completes
 * and is audited — both writes land the same remote state either order. A
 * CONFLICTING dispatched row may still have its write in flight: completing
 * it would claim it landed before the human's write, which cannot be proven
 * — it stays 'cancelling' so the next sweep's corrective write is guaranteed
 * to land last (codex). A pending row never reached YouTube and supersedes; a
 * failed (parked) reply row supersedes the same way, because the owner's
 * decision replaces its attempt;
 * a cancelling row supersedes only when its outcome agrees, else its
 * corrective write stays outstanding for the same in-flight reason.
 */
export async function finalizeHumanIntent(
	channelId: string,
	commentId: string,
	action: string,
	intentId: number,
	expected?: ChannelIdentity,
	dispatchToken?: string
): Promise<boolean> {
	const status = humanFinalStatus(action);
	if (!status) throw new Error(`unsupported human intent '${action}'`);
	const agreeing = (Object.keys(ACTION_OUTCOME) as YoutubeAction[]).filter((verb) => ACTION_OUTCOME[verb] === status);
	return await db.transaction(async (transaction) => {
		await assertChannelActive(channelId, transaction, expected);
		const claimed = await transaction
			.update(comments)
			.set({ status, decidedBy: 'human', restoreIntentId: null, humanDispatchToken: null, humanDispatchState: null })
			.where(and(
				eq(comments.id, commentId),
				eq(comments.channelId, channelId),
				eq(comments.status, 'restoring'),
				eq(comments.restoreIntentId, intentId),
				dispatchToken ? eq(comments.humanDispatchToken, dispatchToken) : isNull(comments.humanDispatchToken),
				dispatchToken ? eq(comments.humanDispatchState, 'in_flight') : isNull(comments.humanDispatchState)
			))
			.returning({ id: comments.id });
		if (!claimed.length) {
			const current = await transaction
				.select({ status: comments.status, humanDispatchToken: comments.humanDispatchToken, humanDispatchState: comments.humanDispatchState })
				.from(comments)
				.where(inArray(comments.id, [commentId]))
				.all();
			if ((current[0]?.humanDispatchToken || current[0]?.humanDispatchState) &&
				(current[0].humanDispatchToken !== dispatchToken || current[0].humanDispatchState !== 'in_flight')) {
				console.warn('finalize: comment %s has a different dispatch owner — leaving its claim unchanged', commentId);
				return false;
			}
			if (current[0] && current[0].status !== status) {
				await transaction
					.update(moderationActions)
					.set({ state: current[0].status === 'pending' || current[0].status === 'held' ? 'pending' : 'cancelling' })
					.where(and(eq(moderationActions.commentId, commentId), eq(moderationActions.state, 'completed')));
			}
			console.warn('finalize: comment %s left restoring mid-flight — conflicting completed actions re-armed for reconciliation', commentId);
			return false;
		}
		const dispatched = agreeing.length
			? await transaction
					.update(moderationActions)
					.set({ state: 'completed' })
					.where(and(
						eq(moderationActions.commentId, commentId),
						eq(moderationActions.state, 'dispatched'),
						inArray(moderationActions.action, agreeing)
					))
					.returning({ action: moderationActions.action, reason: moderationActions.reason, authorHandle: moderationActions.authorHandle })
			: [];
		// Dispatched rows still here disagree with the human outcome — keep
		// them outstanding until a corrective write lands last.
		await transaction
			.update(moderationActions)
			.set({ state: 'cancelling' })
			.where(and(eq(moderationActions.commentId, commentId), eq(moderationActions.state, 'dispatched')));
		await transaction
			.update(moderationActions)
			.set({ state: 'superseded' })
			.where(and(eq(moderationActions.commentId, commentId), inArray(moderationActions.state, ['pending', 'failed'])));
		if (agreeing.length) {
			await transaction
				.update(moderationActions)
				.set({ state: 'superseded' })
				.where(and(
					eq(moderationActions.commentId, commentId),
					eq(moderationActions.state, 'cancelling'),
					inArray(moderationActions.action, agreeing)
				));
		}
		if (dispatched.length) {
			await transaction.insert(auditLog).values(
				dispatched.map((row) => ({
					channelId,
					commentId,
					action: row.action,
					reason: row.reason,
					actor: 'system',
					authorHandle: row.authorHandle ?? null,
					createdAt: new Date().toISOString()
				}))
			);
		}
		return true;
	});
}

/** Reads only the audit bound to this claim, never a historical fallback. */
export async function claimedHumanIntent(
	channelId: string,
	commentId: string,
	intentId: number | null,
	handle: Pick<typeof db, 'select'> = db
) {
	if (intentId === null) return undefined;
	const intent = await handle
		.select({ id: auditLog.id, action: auditLog.action, actor: auditLog.actor })
		.from(auditLog)
		.where(and(
			eq(auditLog.id, intentId),
			eq(auditLog.channelId, channelId),
			eq(auditLog.commentId, commentId),
			eq(auditLog.actor, 'user')
		))
		.get();
	return intent && intent.actor === 'user' && humanFinalStatus(intent.action) ? intent : undefined;
}

async function reconcileHumanClaim(channelId: string, row: { id: string; restoreIntentId: number | null }, accessToken: string,
	deadline?: number, expected?: ChannelIdentity) {
	const intent = await claimedHumanIntent(channelId, row.id, row.restoreIntentId);
	if (!intent) {
		console.warn('reconcile: comment %s has no valid bound human intent — leaving restoring unchanged; owner retry required', row.id);
		return;
	}
	try {
		// Outstanding actions and earlier restores may have taken time since
		// runEnforcement's connector check. Never spend a detached grant.
		await assertChannelActive(channelId, db, expected);
		// Intent lookup can race a request releasing or finishing this claim.
		// Re-read its exact binding immediately before remote dispatch; the
		// initial restoring snapshot is not authority for a replaced row.
		const [current] = await db.select({ status: comments.status, restoreIntentId: comments.restoreIntentId })
			.from(comments).where(and(eq(comments.id, row.id), eq(comments.channelId, channelId))).all();
		if (current?.status !== 'restoring' || current.restoreIntentId !== intent.id) {
			console.warn('reconcile: comment %s changed before human-intent dispatch — skipping stale claim', row.id);
			return;
		}
		assertBeforeDeadline(deadline);
		const dispatch = await reserveHumanDispatch(channelId, row.id, intent.id, expected);
		if (!dispatch) {
			console.warn('reconcile: comment %s has an active or uncertain human write — automatic replay is paused', row.id);
			return;
		}
		await executeHumanDispatch(dispatch, intent.action, accessToken, expected, deadline);
	} catch (error) {
		if (error instanceof DeadlineExceededError || error instanceof ChannelDeactivatedError) throw error;
		console.error(
			`reconcile: could not finish '${intent.action}' for comment ${row.id}: ${error instanceof Error ? error.message : String(error)} — retrying next run`
		);
	}
}

const HUMAN_RECOVERY_PAGE_SIZE = 25;
type HumanRecoveryCursor = { cycleId: string; afterId: string | null; endId: string; done: boolean };

function readHumanRecoveryCursor(raw: string | null): HumanRecoveryCursor | null {
	if (raw === null) return null;
	const value = JSON.parse(raw) as Partial<HumanRecoveryCursor> | null;
	if (!value || typeof value.cycleId !== 'string' || !value.cycleId || typeof value.endId !== 'string' || !value.endId
		|| !(value.afterId === null || typeof value.afterId === 'string') || typeof value.done !== 'boolean') {
		throw new Error('invalid human recovery checkpoint — reconciliation stopped');
	}
	return value as HumanRecoveryCursor;
}

function eligibleHumanClaims(channelId: string) {
	// Keep this predicate identical to the eligible partial index: permanently
	// fenced requests must cost no automatic scan or audit-lookup work.
	return and(eq(comments.channelId, channelId), sql`${comments.status} = 'restoring'`, isNull(comments.humanDispatchToken), isNull(comments.humanDispatchState));
}

function humanRecoveryLease(expected: ChannelIdentity) {
	if (expected.leaseExpiresAt === undefined) return undefined;
	return expected.leaseExpiresAt === null ? isNull(channels.leaseExpiresAt) : eq(channels.leaseExpiresAt, expected.leaseExpiresAt);
}

async function writeHumanRecoveryCursor(channelId: string, previous: string | null, next: HumanRecoveryCursor, expected: ChannelIdentity) {
	const serialized = JSON.stringify(next);
	const changed = await db.transaction(async transaction => {
		await assertChannelActive(channelId, transaction, expected);
		return await transaction.update(channels).set({ humanRecoveryCursor: serialized })
			.where(and(eq(channels.id, channelId), previous === null ? isNull(channels.humanRecoveryCursor) : eq(channels.humanRecoveryCursor, previous), humanRecoveryLease(expected)))
			.returning({ id: channels.id });
	});
	if (!changed.length) {
		console.warn('reconcile: channel %s recovery ownership changed — stopping this page', channelId);
		return null;
	}
	return serialized;
}

async function startHumanRecoveryCycle(channelId: string, raw: string | null, expected: ChannelIdentity) {
	const [last] = await db.select({ id: sql<string>`${comments.id}`.mapWith(comments.id) }).from(sql`${comments} indexed by comments_human_recovery_eligible_idx`).where(eligibleHumanClaims(channelId))
		.orderBy(desc(comments.id)).limit(1).all();
	if (!last) return null;
	const cursor: HumanRecoveryCursor = { cycleId: randomUUID(), afterId: null, endId: last.id, done: false };
	const saved = await writeHumanRecoveryCursor(channelId, raw, cursor, expected);
	return saved === null ? null : { cursor, raw: saved };
}

/** One finite, persisted page per tick; invalid intents cannot pin later work. */
async function reconcileRestoring(channelId: string, accessToken: string, deadline?: number, expected?: ChannelIdentity) {
	assertBeforeDeadline(deadline);
	const channel = await db.select().from(channels).where(eq(channels.id, channelId)).get();
	if (!channel) throw new ChannelDeactivatedError(`channel deactivated mid-run: ${channelId}`);
	const identity = expected ?? channel;
	let raw = channel.humanRecoveryCursor;
	let cursor = readHumanRecoveryCursor(raw);
	if (!cursor || cursor.done) {
		const started = await startHumanRecoveryCycle(channelId, raw, identity);
		if (!started) return;
		({ cursor, raw } = started);
	}
	const page = await db.select({ id: sql<string>`${comments.id}`.mapWith(comments.id), restoreIntentId: sql<number | null>`${comments.restoreIntentId}`.mapWith(comments.restoreIntentId) }).from(sql`${comments} indexed by comments_human_recovery_eligible_idx`)
		.where(and(eligibleHumanClaims(channelId), cursor.afterId === null ? undefined : gt(comments.id, cursor.afterId), lte(comments.id, cursor.endId)))
		.orderBy(asc(comments.id)).limit(HUMAN_RECOVERY_PAGE_SIZE).all();
	let progress = cursor;
	// Sequential settlement is necessary: a provider write must finish before
	// the next one begins. A failed cursor CAS stops the chain immediately.
	await page.reduce((previous, row) => previous.then(async () => {
		if (raw === null) return;
		assertBeforeDeadline(deadline);
		await reconcileHumanClaim(channelId, row, accessToken, deadline, identity);
		progress = { ...progress, afterId: row.id };
		raw = await writeHumanRecoveryCursor(channelId, raw, progress, identity);
	}), Promise.resolve());
	if (raw !== null && (page.length < HUMAN_RECOVERY_PAGE_SIZE || progress.afterId === progress.endId)) {
		// Retain the completed nonce. Replacing it for a new cycle prevents an
		// old worker matching the same cursor/end pair after traversal wraps.
		await writeHumanRecoveryCursor(channelId, raw, { ...progress, done: true }, identity);
	}
}

export async function runEnforcement(
	channelId: string,
	accessToken: string,
	deadline: number | undefined,
	orgId: string | null | undefined,
	deferred: number,
	expected?: ChannelIdentity,
	protection?: ProtectedIdentities
): Promise<{ acted: number; outOfCredits: boolean; replyActionFailures: number }> {
	// ... and again before any YouTube enforcement call.
	await assertChannelActive(channelId, db, expected);
	const { acted, replyActionFailures } = await processOutstandingActions(channelId, accessToken, deadline, expected, protection);
	await reconcileRestoring(channelId, accessToken, deadline, expected);
	if (orgId) {
		await assertChannelActive(channelId, db, expected);
		try {
			await maybeTriggerAutoTopUp(orgId);
		} catch (error) {
			console.error(`auto top-up trigger failed for org ${orgId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (deferred > 0) {
		console.error(
			`out of credits for org ${orgId ?? '(none)'}: ${deferred} comment(s) deferred — AI scoring paused until credits are topped up`
		);
		return { acted, outOfCredits: true, replyActionFailures };
	}
	return { acted, outOfCredits: false, replyActionFailures };
}
