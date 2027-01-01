import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

vi.mock('$env/dynamic/private', () => ({ env: { UNLIMITED_ACCESS_EMAILS: '', MODERATY_DEPLOYMENT: 'official-hosted' } }));

import { countDbStatements, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channels, comments, creditTransactions, moderationActions, organizations } from '$lib/server/db/schema';
import { decisionSetArb } from '$lib/server/pbt-support';
import { stageOrAuditDecisions } from './staging';
import type { Decision } from './types';

const TABLES = ['comments', 'audit_log', 'moderation_actions', 'channels', 'organizations', 'credit_transactions', 'channel_allowed_handles'];
setupTestDb(TABLES);
beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));

const IDENTITY = { userId: 'user', refreshTokenEnc: 'grant' };

async function arrange(credits: number | null, plan = 'free', channel: Partial<typeof channels.$inferInsert> = {}) {
	await wipeTables(TABLES);
	await testDb().db.insert(organizations).values({ id: 'org', name: 'Org', creditsRemaining: credits, plan });
	await testDb().db.insert(channels).values({ id: 'UC1', title: 'Channel', orgId: 'org', ...IDENTITY, ...channel });
}
async function written() {
	const db = testDb().db;
	return {
		comments: await db.select().from(comments).all(),
		actions: await db.select().from(moderationActions).all(),
		audits: await db.select().from(auditLog).all(),
		charges: await db.select().from(creditTransactions).all(),
		balance: (await db.select().from(organizations).get())!.creditsRemaining
	};
}
const counts = (decisions: Decision[]) => ({
	acted: decisions.filter((d) => d.youtubeAction).length,
	queued: decisions.filter((d) => d.auditAction === 'queue').length,
	stagedCount: decisions.length
});
const byId = <T>(rows: T[], id: (row: T) => string) => [...rows].sort((a, b) => id(a).localeCompare(id(b)));
const audit = (d: Decision, action: string) => ({ channelId: 'UC1', commentId: d.comment.id, action, reason: d.reason, actor: 'system', authorHandle: d.comment.authorHandle ?? null });
const pick = <T extends object, K extends keyof T>(row: T, keys: K[]) => Object.fromEntries(keys.map((key) => [key, row[key]]));
const AUDIT_KEYS: (keyof typeof auditLog.$inferSelect)[] = ['channelId', 'commentId', 'action', 'reason', 'actor', 'authorHandle'];

test('a live run stores each comment without its author, one pending action per remote verdict, and each billable comment charged once', async () => {
	await fc.assert(
		fc.asyncProperty(decisionSetArb, fc.constantFrom(null, 100), fc.constantFrom('free', 'lifetime'), async (decisions, credits, plan) => {
			await arrange(credits, plan);
			await expect(stageOrAuditDecisions('UC1', decisions, false, { orgId: 'org', expected: IDENTITY })).resolves.toEqual(counts(decisions));
			const after = await written();
			const sorted = byId(decisions, (d) => d.comment.id);
			expect(byId(after.comments, (row) => row.id)).toEqual(sorted.map((d) => expect.objectContaining({
				id: d.comment.id, channelId: 'UC1', text: d.comment.text.slice(0, 500), publishedAt: d.comment.publishedAt, status: d.status,
				decidedBy: d.decidedBy, matchedRuleId: d.matchedRuleId, aiScore: d.aiScore, parentId: d.comment.parentId ?? null, authorName: null, authorChannelId: null
			})));
			expect(byId(after.actions, (row) => row.commentId)).toEqual(sorted.filter((d) => d.youtubeAction).map((d) => expect.objectContaining({
				commentId: d.comment.id, channelId: 'UC1', action: d.youtubeAction, reason: d.reason, authorHandle: d.comment.authorHandle ?? null, state: 'pending', lastAttemptAt: null
			})));
			// An enforced verdict is audited when YouTube confirms it; a queued one also records why it waits.
			expect(byId(after.audits, (row) => row.commentId).map((row) => pick(row, AUDIT_KEYS))).toEqual(sorted.filter((d) => !d.youtubeAction || d.auditAction === 'queue').map((d) => audit(d, d.auditAction!)));
			expect(after.audits.map((row) => row.text).filter(Boolean)).toEqual([]);
			const billed = credits !== null && plan === 'free' ? sorted.filter((d) => d.billable) : [];
			expect(after.charges.map((row) => row.refId).sort()).toEqual(billed.map((d) => d.comment.id));
			expect(after.balance).toBe(credits === null ? null : credits - billed.length);
		}),
		{ numRuns: 100 }
	);
});

test('a dry run writes only audit rows, one per decision, with the text cut to 500', async () => {
	await fc.assert(
		fc.asyncProperty(decisionSetArb, async (decisions) => {
			await arrange(100);
			await expect(stageOrAuditDecisions('UC1', decisions, true, { orgId: 'org', expected: IDENTITY })).resolves.toEqual(counts(decisions));
			const { audits, ...rest } = await written();
			expect(rest).toEqual({ comments: [], actions: [], charges: [], balance: 100 });
			const sorted = byId(decisions, (d) => d.comment.id);
			expect(byId(audits, (row) => row.commentId).map((row) => pick(row, [...AUDIT_KEYS, 'text']))).toEqual(sorted.map((d) => ({ ...audit(d, 'dry-run'), text: d.comment.text.slice(0, 500) })));
		}),
		{ numRuns: 100 }
	);
});

test('a balance that runs out during the run stages nothing at all', async () => {
	await fc.assert(
		fc.asyncProperty(decisionSetArb, fc.nat(), fc.nat(), async (drawn, pick, short) => {
			// At least one comment costs a credit, and the balance covers fewer than all that do.
			const decisions = drawn.map((d, i) => (i === pick % drawn.length ? { ...d, billable: true } : d));
			const billable = decisions.filter((d) => d.billable);
			const balance = short % billable.length;
			await arrange(balance);
			const failure = await stageOrAuditDecisions('UC1', decisions, false, { orgId: 'org', expected: IDENTITY }).catch((error: Error) => error.message);
			// The first comment left uncharged is named.
			expect(failure).toContain(`comment ${billable[balance].comment.id}`);
			expect(await written()).toEqual({ comments: [], actions: [], audits: [], charges: [], balance });
		}),
		{ numRuns: 100 }
	);
});

test('a channel paused, reconnected or taken over during the run takes no writes', async () => {
	const changeArb = fc.constantFrom<Partial<typeof channels.$inferInsert>>({ active: 0 }, { userId: 'someone-else' }, { userId: null }, { refreshTokenEnc: 'new-grant' });
	await fc.assert(
		fc.asyncProperty(decisionSetArb, changeArb, fc.boolean(), async (decisions, change, dryRun) => {
			await arrange(100, 'free', change);
			await expect(stageOrAuditDecisions('UC1', decisions, dryRun, { orgId: 'org', expected: IDENTITY })).rejects.toThrow('UC1');
			expect(await written()).toEqual({ comments: [], actions: [], audits: [], charges: [], balance: 100 });
		}),
		{ numRuns: 100 }
	);
});

test('the number of database statements does not grow with the batch', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 20, max: 300 }), async (size) => {
			await arrange(1000);
			const batch = (count: number, prefix: string): Decision[] => Array.from({ length: count }, (_, i) => ({
				comment: { id: `${prefix}-${i}`, threadId: 't', videoId: null, authorChannelId: 'a', authorName: 'Ann', text: 'words', publishedAt: '2026-01-01T00:00:00.000Z' },
				status: 'pending', decidedBy: 'ai', matchedRuleId: null, aiScore: '{}', auditAction: 'queue', reason: 'why', youtubeAction: 'hold', billable: true
			}));
			const run = (decisions: Decision[]) => countDbStatements(testDb().db, () => stageOrAuditDecisions('UC1', decisions, false, { orgId: 'org', expected: IDENTITY }));
			const small = await run(batch(2, 'small'));
			const large = await run(batch(size, 'large'));
			expect(large.count).toBe(small.count);
			expect((await written()).charges).toHaveLength(size + 2);
		}),
		{ numRuns: 100 }
	);
});
