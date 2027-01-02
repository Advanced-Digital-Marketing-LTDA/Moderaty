import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

const mocks = vi.hoisted(() => ({ resolveHandleChannelId: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: { UNLIMITED_ACCESS_EMAILS: '', MODERATY_DEPLOYMENT: 'official-hosted' } }));
vi.mock('$lib/server/youtube', async (original) => ({ ...(await original<typeof import('$lib/server/youtube')>()), resolveHandleChannelId: mocks.resolveHandleChannelId }));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channelAllowedHandles, channels, comments, creditTransactions, moderationActions, organizations } from '$lib/server/db/schema';
import { VERDICTS, decisionSetArb } from '$lib/server/pbt-support';
import { stageDecisions } from './staging';
import type { Decision } from './types';

const TABLES = ['audit_log', 'moderation_actions', 'comments', 'channels', 'credit_transactions', 'organizations', 'channel_allowed_handles'];
setupTestDb(TABLES);
beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const OLD = '2020-06-15T00:00:00.000Z';
const CLAIMS = {
	restoring: { status: 'restoring', humanDispatchToken: null, humanDispatchState: null },
	inFlight: { status: 'rejected', humanDispatchToken: 'owner-token', humanDispatchState: 'in_flight' },
	uncertain: { status: 'rejected', humanDispatchToken: 'owner-token', humanDispatchState: 'uncertain' },
	stateOnly: { status: 'rejected', humanDispatchToken: null, humanDispatchState: 'uncertain' }
} as const;
const earlierArb = fc.record({
	claim: fc.option(fc.constantFrom(...(Object.keys(CLAIMS) as (keyof typeof CLAIMS)[])), { nil: null }),
	action: fc.option(fc.constantFrom('pending', 'dispatched', 'completed', 'superseded'), { nil: null }),
	parentId: fc.constantFrom(null, 'parent')
});
type Earlier = typeof earlierArb extends fc.Arbitrary<infer T> ? T : never;
/** A page where each comment was already stored by an earlier run, or not. */
const pageArb = decisionSetArb.chain((decisions) =>
	fc.tuple(fc.constant(decisions), fc.array(fc.option(earlierArb, { nil: null }), { minLength: decisions.length, maxLength: decisions.length }))
);

async function arrange(decisions: Decision[], earlier: (Earlier | null)[], credits = 1000) {
	await wipeTables(TABLES);
	const db = testDb().db;
	await db.insert(organizations).values({ id: 'org', name: 'Org', creditsRemaining: credits });
	await db.insert(channels).values({ id: 'UC1', userId: 'user', orgId: 'org', title: 'Channel', refreshTokenEnc: 'grant' });
	for (const [i, before] of earlier.entries()) {
		if (!before) continue;
		const id = decisions[i].comment.id;
		await db.insert(comments).values({ id, channelId: 'UC1', text: 'old text', publishedAt: OLD, status: 'approved', decidedBy: 'human', matchedRuleId: 42, aiScore: 'old', createdAt: OLD, feedbackDigestedAt: OLD, parentId: before.parentId, ...(before.claim ? CLAIMS[before.claim] : {}) });
		if (before.action) await db.insert(moderationActions).values({ commentId: id, channelId: 'UC1', action: 'reject', reason: 'old reason', state: before.action, lastAttemptAt: OLD, lastManualRetryAt: OLD });
	}
}
const rowsById = async () => ({
	comments: new Map((await testDb().db.select().from(comments).all()).map((row) => [row.id, row])),
	actions: new Map((await testDb().db.select().from(moderationActions).all()).map((row) => [row.commentId, row]))
});
const charges = async () => (await testDb().db.select().from(creditTransactions).all()).map((row) => row.refId).sort();
const options = (chargeScope: string | null, scanStamp: string | null = chargeScope) => ({ orgId: 'org', expected: { userId: 'user', refreshTokenEnc: 'grant' }, rescan: { chargeScope, scanStamp } });

test('a rescan replaces each stored verdict and its outstanding action, and leaves claimed human decisions and settled history alone', async () => {
	await fc.assert(
		fc.asyncProperty(pageArb, async ([decisions, earlier]) => {
			await arrange(decisions, earlier);
			const before = await rowsById();
			const claimed = decisions.filter((_, i) => earlier[i]?.claim);
			const open = decisions.filter((d) => !claimed.includes(d));
			const result = await stageDecisions('UC1', decisions, options('scan', 'stamp'));
			expect(result).toEqual({ acted: open.filter((d) => d.youtubeAction).length, queued: open.filter((d) => d.auditAction === 'queue').length, stagedCount: open.length });
			expect(decisions).toHaveLength(earlier.length);
			const after = await rowsById();

			for (const [i, d] of decisions.entries()) {
				const id = d.comment.id;
				const was = earlier[i];
				if (was?.claim) {
					// Only the visit is recorded.
					expect(after.comments.get(id)).toEqual({ ...before.comments.get(id), scanId: 'stamp' });
					expect(after.actions.get(id)).toEqual(before.actions.get(id));
					continue;
				}
				expect(after.comments.get(id)).toMatchObject({ text: d.comment.text.slice(0, 500), publishedAt: d.comment.publishedAt, status: d.status, decidedBy: d.decidedBy, matchedRuleId: d.matchedRuleId, aiScore: d.aiScore, scanId: 'stamp' });
				if (was) expect(after.comments.get(id)).toMatchObject({ createdAt: OLD, feedbackDigestedAt: OLD, parentId: was.parentId });
				const action = after.actions.get(id);
				if (d.youtubeAction) expect(action).toMatchObject({ action: d.youtubeAction, reason: d.reason, authorHandle: d.comment.authorHandle ?? null, state: 'pending', lastAttemptAt: null, lastManualRetryAt: null });
				else if (was?.action) {
					const state = { pending: 'superseded', dispatched: 'cancelling', completed: 'completed', superseded: 'superseded' }[was.action];
					expect(action).toEqual({ ...before.actions.get(id), state });
				} else expect(action).toBeUndefined();
			}
			const audited = (await testDb().db.select().from(auditLog).all()).map((row) => row.commentId);
			expect(audited.sort()).toEqual(open.filter((d) => !d.youtubeAction || d.auditAction === 'queue').map((d) => d.comment.id).sort());
			expect(await charges()).toEqual(open.filter((d) => d.billable).map((d) => `${d.comment.id}#scan`).sort());
		}),
		{ numRuns: 100 }
	);
});

test('each scan charges a billable comment once however often it is retried, and a scan without an id shares the live charge', async () => {
	await fc.assert(
		fc.asyncProperty(decisionSetArb, fc.array(fc.constantFrom(null, 'scan-a', 'scan-b'), { minLength: 1, maxLength: 5 }), async (decisions, scans) => {
			await arrange(decisions, decisions.map(() => null));
			const billable = decisions.filter((d) => d.billable).map((d) => d.comment.id);
			await stageDecisions('UC1', decisions, { orgId: 'org' });
			expect(await charges()).toEqual([...billable].sort());
			for (const scan of scans) await stageDecisions('UC1', decisions, options(scan));
			const scoped = [...new Set(scans)].filter((scan) => scan !== null);
			expect(await charges()).toEqual([...billable, ...scoped.flatMap((scan) => billable.map((id) => `${id}#${scan}`))].sort());
			expect((await testDb().db.select().from(organizations).get())!.creditsRemaining).toBe(1000 - billable.length * (1 + scoped.length));
			expect((await rowsById()).comments.size).toBe(decisions.length);
		}),
		{ numRuns: 100 }
	);
});

test('a page of only claimed comments is stamped, unless the channel was reconnected meanwhile', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...(Object.keys(CLAIMS) as (keyof typeof CLAIMS)[])), fc.boolean(), fc.boolean(), async (claim, released, reconnected) => {
			const decision: Decision = { comment: { id: 'c1', threadId: 't', videoId: null, authorChannelId: 'a', authorName: 'Ann', text: 'x', publishedAt: OLD }, ...VERDICTS[0], reason: 'r', matchedRuleId: null, aiScore: '{}' };
			await arrange([decision], [{ claim, action: null, parentId: null }]);
			if (released) await testDb().db.update(comments).set({ status: 'rejected', humanDispatchToken: null, humanDispatchState: null });
			if (reconnected) await testDb().db.update(channels).set({ refreshTokenEnc: 'new-grant' });
			const run = stageDecisions('UC1', [], { ...options('scan'), protectedIds: ['c1'] });
			if (reconnected) await expect(run).rejects.toThrow('UC1');
			else await expect(run).resolves.toEqual({ acted: 0, queued: 0, stagedCount: 0 });
			const stored = (await rowsById()).comments.get('c1')!;
			expect(stored.scanId).toBe(released || reconnected ? null : 'scan');
			expect(await charges()).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('protection that overrides a verdict after scoring still charges the AI call once, and never for free', async () => {
	await fc.assert(
		fc.asyncProperty(decisionSetArb, fc.constantFrom('verified', 'unresolved'), fc.boolean(), async (decisions, kind, broke) => {
			await arrange(decisions, decisions.map(() => null), broke ? 0 : 1000);
			await testDb().db.insert(channelAllowedHandles).values({ channelId: 'UC1', handle: 'protected_handle', createdAt: OLD });
			const author = decisions[0].comment.authorChannelId;
			mocks.resolveHandleChannelId.mockImplementation(async () => {
				if (kind === 'unresolved') throw new Error('Unavailable');
				return author;
			});
			const billable = decisions.filter((d) => d.billable).map((d) => d.comment.id);
			const stage = () => stageDecisions('UC1', decisions, { ...options('scan'), accessToken: 'token' });
			if (broke && billable.length) {
				await expect(stage()).rejects.toThrow('credit charge failed');
				expect(await rowsById()).toEqual({ comments: new Map(), actions: new Map() });
			} else {
				await stage();
				await stage();
				expect(await charges()).toEqual(billable.map((id) => `${id}#scan`).sort());
				const after = await rowsById();
				for (const d of decisions) {
					const isProtected = kind === 'verified' && d.comment.authorChannelId === author;
					if (isProtected) {
						expect(after.comments.get(d.comment.id)).toMatchObject({ status: 'approved', decidedBy: 'allowlist' });
						expect(after.actions.get(d.comment.id)).toBeUndefined();
					} else if (kind === 'unresolved') {
						expect(after.comments.get(d.comment.id)).toMatchObject({ status: 'pending', decidedBy: 'none' });
						expect(after.actions.get(d.comment.id)).toMatchObject({ action: 'hold' });
					}
				}
			}
		}),
		{ numRuns: 100 }
	);
});
