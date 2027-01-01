import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

const model = vi.hoisted(() => ({
	scoreComment: vi.fn(),
	detectJailbreak: vi.fn(),
	fetchVideoMetadata: vi.fn(),
	fetchAuthorHandles: vi.fn()
}));
vi.mock('$env/dynamic/private', () => ({ env: { UNLIMITED_ACCESS_EMAILS: '', MODERATY_DEPLOYMENT: 'official-hosted' } }));
vi.mock('$lib/server/moderation', () => ({ scoreComment: model.scoreComment, serializeScores: () => '{}' }));
vi.mock('$lib/server/tone', () => ({ scoreTone: async () => ({ score: 0 }) }));
vi.mock('$lib/server/jailbreak', () => ({ detectJailbreak: model.detectJailbreak }));
vi.mock('$lib/server/youtube', async (original) => ({
	...(await original<typeof import('$lib/server/youtube')>()),
	fetchVideoMetadata: model.fetchVideoMetadata,
	fetchAuthorHandles: model.fetchAuthorHandles
}));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channels, comments, creditTransactions, organizations } from '$lib/server/db/schema';
import type { NewComment } from '$lib/server/youtube';
import { decideNewComments } from './scoring';
import { stageDecisions, stageOrAuditDecisions } from './staging';

const TABLES = ['channels', 'comments', 'rules', 'channel_allowed_handles', 'organizations', 'credit_transactions', 'audit_log', 'moderation_actions', 'stripe_subscription_periods'];
setupTestDb(TABLES);
beforeEach(() => {
	model.detectJailbreak.mockResolvedValue({ flagged: false, confidence: 0.1 });
	model.fetchVideoMetadata.mockResolvedValue(new Map());
	model.fetchAuthorHandles.mockResolvedValue(new Map());
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const AT = '2026-01-01T00:00:00.000Z';
const CLAIMS = {
	restoring: { status: 'restoring', humanDispatchToken: null, humanDispatchState: null },
	inFlight: { status: 'rejected', humanDispatchToken: 'owner', humanDispatchState: 'in_flight' },
	uncertain: { status: 'rejected', humanDispatchToken: 'owner', humanDispatchState: 'uncertain' },
	stateOnly: { status: 'rejected', humanDispatchToken: null, humanDispatchState: 'uncertain' }
} as const;
type ClaimKind = keyof typeof CLAIMS;
/** When the owner's claim on a stored comment appears, relative to the scan. */
type When = 'never' | 'before' | 'releasedBeforeStaging' | 'duringScoring';
const itemArb = fc.record({
	kind: fc.constantFrom<ClaimKind>(...(Object.keys(CLAIMS) as ClaimKind[])),
	when: fc.constantFrom<When>('never', 'before', 'releasedBeforeStaging', 'duringScoring')
});
const pageArb = fc.array(itemArb, { minLength: 1, maxLength: 5 });

const idOf = (index: number) => `c${index}`;
const comment = (index: number): NewComment => ({ id: idOf(index), threadId: idOf(index), videoId: `video-${index}`, authorChannelId: `author-${index}`, authorName: 'Author', text: idOf(index), publishedAt: AT });
const options = { accessToken: 'token', toneLevel: 2, protections: { protectLgbtqia: 0, protectWomen: 0 }, openAiKey: 'key', rescore: true, consumeCredits: true, orgId: 'org', scanStamp: 'scan' };
const balance = async () => (await testDb().db.select().from(organizations).get())!.creditsRemaining;
const rows = async () => new Map((await testDb().db.select().from(comments).all()).map((row) => [row.id, row]));
const claim = (index: number, kind: ClaimKind) => testDb().db.update(comments).set(CLAIMS[kind]).where(eq(comments.id, idOf(index)));
const release = () => testDb().db.update(comments).set({ status: 'rejected', humanDispatchToken: null, humanDispatchState: null });

async function arrange(items: { kind: ClaimKind; when: When }[], credits: number) {
	await wipeTables(TABLES);
	model.scoreComment.mockReset();
	model.scoreComment.mockResolvedValue({ score: 0.1, scores: {} });
	model.fetchVideoMetadata.mockClear();
	await testDb().db.insert(organizations).values({ id: 'org', name: 'Org', creditsRemaining: credits });
	await testDb().db.insert(channels).values({ id: 'channel', userId: 'owner', orgId: 'org', title: 'Channel', refreshTokenEnc: 'enc' });
	for (const [index, item] of items.entries()) {
		await testDb().db.insert(comments).values({ id: idOf(index), channelId: 'channel', text: 'stored', publishedAt: AT, status: 'approved', decidedBy: 'ai' });
		if (item.when === 'before' || item.when === 'releasedBeforeStaging') await claim(index, item.kind);
	}
}
const page = (size: number) => ({ comments: Array.from({ length: size }, (_, index) => comment(index)), nextPageToken: null, reachedCursor: true });
const where = (items: { when: When }[], ...whens: When[]) => items.flatMap((item, index) => (whens.includes(item.when) ? [idOf(index)] : []));
const stage = (batch: Awaited<ReturnType<typeof decideNewComments>>) =>
	stageDecisions('channel', batch.decisions, { orgId: 'org', protectedIds: batch.protectedIds, expected: { userId: 'owner', refreshTokenEnc: 'enc' }, rescan: { scanStamp: 'scan', chargeScope: 'scan' } });

test('a rescan spends nothing on claimed comments, preserves every claim, and marks what it visited', async () => {
	await fc.assert(
		fc.asyncProperty(pageArb, fc.nat(5), async (items, credits) => {
			await arrange(items, credits);
			model.scoreComment.mockImplementation(async (text: string) => {
				const index = Number(text.slice(1));
				if (items[index].when === 'duringScoring') await claim(index, items[index].kind);
				return { score: 0.1, scores: {} };
			});
			const claimedBefore = where(items, 'before', 'releasedBeforeStaging');
			const eligible = items.map((_, index) => idOf(index)).filter((id) => !claimedBefore.includes(id));
			const batch = await decideNewComments('channel', page(items.length), options);
			expect([...batch.protectedIds].sort()).toEqual(claimedBefore);
			expect(batch.deferred).toBe(Math.max(0, eligible.length - credits));
			expect(batch.decisions).toHaveLength(Math.min(eligible.length, credits));
			expect(model.scoreComment).toHaveBeenCalledTimes(batch.decisions.length);
			expect(model.fetchVideoMetadata.mock.calls.flatMap(([ids]) => ids).sort()).toEqual(eligible.map((id) => `video-${id.slice(1)}`));
			for (const id of where(items, 'releasedBeforeStaging')) await testDb().db.update(comments).set({ status: 'rejected', humanDispatchToken: null, humanDispatchState: null }).where(eq(comments.id, id));
			const beforeStaging = await rows();
			await stage(batch);
			const after = await rows();
			const decided = batch.decisions.map((decision) => decision.comment.id);
			const free = decided.filter((id) => items[Number(id.slice(1))].when !== 'duringScoring');
			for (const [index, item] of items.entries()) {
				const id = idOf(index);
				if (item.when === 'before') expect(after.get(id)).toEqual({ ...beforeStaging.get(id), scanId: 'scan' });
				else if (item.when === 'releasedBeforeStaging') expect(after.get(id)).toEqual(beforeStaging.get(id));
				else if (item.when === 'duringScoring' && decided.includes(id)) expect(after.get(id)).toEqual({ ...beforeStaging.get(id), scanId: 'scan' });
			}
			expect(await balance()).toBe(credits - free.length);
			expect((await testDb().db.select().from(creditTransactions).all()).map((row) => row.refId).sort()).toEqual(free.map((id) => `${id}#scan`).sort());
			expect((await testDb().db.select().from(auditLog).all()).map((row) => row.commentId).sort()).toEqual(free.sort());

			// What this scan marked stays skipped, even once the owner lets go.
			await release();
			const again = await decideNewComments('channel', page(items.length), options);
			const marked = [...after.values()].filter((row) => row.scanId === 'scan').map((row) => row.id);
			expect(again.decisions.map((decision) => decision.comment.id).filter((id) => marked.includes(id))).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('a reconnected channel takes no scan mark, even on a page that is all claimed', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(itemArb.map((item) => ({ ...item, when: 'before' as const })), { minLength: 1, maxLength: 3 }), fc.constantFrom({ userId: 'new-owner' }, { refreshTokenEnc: 'new-grant' }, { active: 0 }), async (items, change) => {
			await arrange(items, 5);
			const batch = await decideNewComments('channel', page(items.length), options);
			await testDb().db.update(channels).set(change);
			await expect(stage(batch)).rejects.toThrow(/deactivated/);
			expect([...(await rows()).values()].map((row) => row.scanId)).toEqual(items.map(() => null));
		}),
		{ numRuns: 100 }
	);
});

test('a dry-run preview scores claimed comments too, and changes no row and no credit', async () => {
	await fc.assert(
		fc.asyncProperty(pageArb, fc.nat(3), async (items, credits) => {
			await arrange(items, credits);
			const before = await rows();
			const batch = await decideNewComments('channel', page(items.length), { ...options, consumeCredits: false });
			expect(batch.protectedIds).toEqual([]);
			expect(batch.decisions).toHaveLength(items.length);
			await stageOrAuditDecisions('channel', batch.decisions, true, { orgId: 'org' });
			expect(await rows()).toEqual(before);
			expect(await balance()).toBe(credits);
			expect(await testDb().db.select().from(creditTransactions).all()).toEqual([]);
			expect((await testDb().db.select().from(auditLog).all()).map((row) => row.action)).toEqual(items.map(() => 'dry-run'));
		}),
		{ numRuns: 100 }
	);
});
