import fc from 'fast-check';
import { asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { OPENAI_API_KEY: 'deployment-key', DRY_RUN: 'false', UNLIMITED_ACCESS_EMAILS: '', MODERATY_DEPLOYMENT: 'official-hosted' } as Record<string, string | undefined>,
	fetchNewComments: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/crypto', () => ({ decrypt: (enc: string) => `decrypted:${enc}` }));
vi.mock('$lib/server/youtube', () => ({ refreshAccessToken: async () => 'access-token', fetchNewComments: mocks.fetchNewComments }));

import { countDbStatements, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { isoTimestampArb, toIso } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { THEMES, commentText, stubClassifier, type Verdict } from '$lib/server/testdigest';
import { channels, comments, creditTransactions, feedbackDigests, feedbackFindings, feedbackHistoryComments, findingEvidence, organizations, stripeSubscriptionPeriods } from '$lib/server/db/schema';
import * as ledger from './billing/ledger';
import { DIGEST_COMMENT_CAP, PER_100_COUNT, WEEK_MS, digestDue, enabledCategories, generateFeedbackDigest, runFeedbackPreview, startFeedbackPreview, type DigestResult } from './feedbackDigest';
import { groupFeedback } from './feedbackGroup';
import { concealEvidence } from './feedbackSanitize';
import { DeadlineExceededError } from './http';

const TABLES = ['finding_evidence', 'feedback_findings', 'feedback_digests', 'feedback_history_comments', 'comments', 'channels', 'organizations', 'credit_transactions', 'stripe_subscription_periods'];
setupTestDb(TABLES);

const BOUNDARY = '2025-01-01T00:00:00.000Z';
const EPOCH = '1970-01-01T00:00:00.000Z';
const DAY = 86_400_000;
const CATEGORIES = ['question', 'criticism', 'correction', 'request'] as const;
type Channel = typeof channels.$inferSelect;
type Source = { id: string; text: string; publishedAt: string };

const quiet = () => (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
let logs = quiet();

beforeEach(() => {
	logs = quiet();
	mocks.env.DRY_RUN = 'false';
});
afterEach(() => {
	expectInformativeLogs(...logs);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function reset(over: Partial<Channel> = {}, org: Partial<typeof organizations.$inferInsert> = {}): Promise<Channel> {
	await wipeTables(TABLES);
	mocks.fetchNewComments.mockReset();
	for (const log of logs) log.mockClear();
	await testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', creditsRemaining: 1000, ...org });
	return seedChannel(over);
}
async function seedChannel(over: Partial<Channel> = {}): Promise<Channel> {
	const [row] = await testDb().db.insert(channels).values({ id: 'UC1', userId: 'user-1', orgId: 'org-1', title: 'Channel', refreshTokenEnc: 'enc', feedbackEnabled: 1, ...over }).returning();
	return row;
}
async function store(rows: Array<Source & Partial<typeof comments.$inferInsert>>): Promise<void> {
	if (rows.length) await testDb().db.insert(comments).values(rows.map((row) => ({ channelId: 'UC1', status: 'held', decidedBy: 'human', ...row })));
}
/** An organization per way to pay, and whether a comment costs it anything. */
const PERIOD = { orgId: 'org-1', subscriptionId: 'sub', invoiceId: 'in', periodKey: 'p', periodStart: '2020-01-01T00:00:00.000Z', periodEnd: '2099-01-01T00:00:00.000Z' };
const FUNDING = {
	credits: { org: { plan: 'free', creditsRemaining: 50 }, pays: true, period: false },
	'hosted plan': { org: { plan: 'hosted', creditsRemaining: null }, pays: true, period: true },
	subscription: { org: { plan: 'free', creditsRemaining: null, stripeSubscriptionId: 'sub' }, pays: true, period: true },
	lifetime: { org: { plan: 'lifetime', creditsRemaining: null, openaiKeyEnc: 'org', stripeSubscriptionId: 'sub' }, pays: false, period: true },
	'lifetime alone': { org: { plan: 'lifetime', creditsRemaining: null, openaiKeyEnc: 'org' }, pays: false, period: false },
	'never billed': { org: { plan: 'free', creditsRemaining: null }, pays: false, period: true }
} as const;
const servePage = (sources: Source[], nextPageToken: string | null = null) => mocks.fetchNewComments.mockResolvedValue({ comments: sources, nextPageToken, reachedCursor: nextPageToken === null });

/** Everything a run can leave behind. */
async function world() {
	const { db } = testDb();
	const all = await Promise.all([
		db.select().from(channels).orderBy(asc(channels.id)).all(),
		db.select().from(comments).orderBy(asc(comments.id)).all(),
		db.select().from(feedbackHistoryComments).orderBy(asc(feedbackHistoryComments.id)).all(),
		db.select().from(feedbackDigests).orderBy(asc(feedbackDigests.id)).all(),
		db.select().from(feedbackFindings).orderBy(asc(feedbackFindings.id)).all(),
		db.select().from(findingEvidence).orderBy(asc(findingEvidence.id)).all(),
		db.select().from(creditTransactions).all(),
		db.select().from(organizations).get()
	]);
	const [channelRows, stored, history, digests, findings, evidence, charges, org] = all;
	return { channel: channelRows.find(({ id }) => id === 'UC1'), channels: channelRows, comments: stored, history, digests, findings, evidence, charges: charges.map(({ refId }) => refId).sort(), chargedFor: [...new Set(charges.map(({ refType }) => refType))], credits: org?.creditsRemaining };
}
const stopped = () => logs[0].mock.calls.filter(([message]) => message === 'feedback digest stopped:').map(([, details]) => details);

/** The same instant with an offset that sorts differently as text. */
const withOffset = (iso: string) => toIso(Date.parse(iso) + 5.5 * 3_600_000).replace('Z', '+05:30');
const instantArb = fc.tuple(fc.nat({ max: 6 }), fc.boolean()).map(([day, offset]) => (offset ? withOffset : (iso: string) => iso)(toIso(Date.UTC(2026, 0, 1) + day * DAY)));
const verdictArb: fc.Arbitrary<Verdict | null> = fc.oneof(
	{ weight: 8, arbitrary: fc.record({ category: fc.constantFrom('question', 'question', 'question', 'criticism', 'request', 'none'), claim: fc.constantFrom(...Object.keys(THEMES)), hasAbuse: fc.boolean() }) },
	{ weight: 1, arbitrary: fc.constant(null) }
);
const entryArb = fc.record({ verdict: verdictArb, publishedAt: instantArb, padding: fc.constantFrom(0, 0, 500) });
type Entry = typeof entryArb extends fc.Arbitrary<infer T> ? T : never;
const sourceOf = ({ verdict, publishedAt, padding }: Entry, index: number): Source => ({ id: `c${index}`, text: commentText(verdict, index, padding), publishedAt });
const oldestFirst = (sources: Source[]) => sources.toSorted((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt) || (a.id < b.id ? -1 : 1));
const settingsArb = fc.record({ feedbackThreshold: fc.constantFrom(null, 1, 2, 3), feedbackCategories: fc.constantFrom(null, 'question', 'request,question'), mergeBroken: fc.boolean() });
type Settings = typeof settingsArb extends fc.Arbitrary<infer T> ? T : never;

/** What analyzing `batch` must report, given the grouping rules that have their own tests. */
function analysisOf(batch: Source[], { feedbackThreshold, feedbackCategories, mergeBroken }: Settings) {
	const threshold = feedbackThreshold ?? 3;
	const categories: string[] = feedbackCategories?.split(',') ?? [...CATEGORIES];
	const verdicts = batch.filter(({ text }) => !text.startsWith('unclassifiable')).map((source) => ({ source, verdict: JSON.parse(source.text) as Verdict }));
	const mergeable = categories.filter((category) => verdicts.filter(({ verdict }) => verdict.category === category).length >= Math.max(2, threshold));
	const rows = verdicts.map(({ source, verdict }) => {
		const merged = mergeable.includes(verdict.category) && !mergeBroken;
		return { commentId: source.id, text: source.text, publishedAt: source.publishedAt, ...verdict, claim: merged ? THEMES[verdict.claim] : verdict.claim };
	});
	return { classified: rows.length, failed: batch.length - rows.length, merges: mergeable.length, degraded: mergeBroken && mergeable.length > 0, ...groupFeedback(rows, { categories, threshold }) };
}
type Analysis = ReturnType<typeof analysisOf>;

/** The stored digest `id` holds exactly the analysis: its counts, its findings, and evidence pinned to the text that was read. */
function expectStoredAnalysis(after: Awaited<ReturnType<typeof world>>, id: number, analysis: Analysis): void {
	const digest = after.digests.find((row) => row.id === id);
	expect(digest).toMatchObject({ commentsClassified: analysis.classified, commentsFailed: analysis.failed, pooledCount: analysis.pooled, clusteringDegraded: Number(analysis.degraded), error: null });
	const findings = after.findings.filter((row) => row.digestId === id);
	expect(findings.map(({ category, summary, supporterCount }) => ({ category, summary, supporterCount }))).toEqual(analysis.findings.map(({ category, summary, supporterCount }) => ({ category, summary, supporterCount })));
	for (const [index, finding] of findings.entries()) {
		expect(after.evidence.filter((row) => row.findingId === finding.id).map(({ commentId, sanitizedExcerpt, hasAbuse, sourceText }) => ({ commentId, sanitizedExcerpt, hasAbuse, sourceText }))).toEqual(
			analysis.findings[index].evidence.map(({ commentId, text, hasAbuse }) => ({ commentId, sanitizedExcerpt: concealEvidence(text.slice(0, 500), { hasAbuse }).text, hasAbuse: Number(hasAbuse), sourceText: text }))
		);
	}
}
const resultOf = (analysis: Analysis, digestId: number, creditsUsed: number): DigestResult => ({
	status: 'complete', digestId, commentsClassified: analysis.classified, commentsFailed: analysis.failed, findings: analysis.findings.length, pooled: analysis.pooled, creditsUsed, ...(analysis.degraded ? { clusteringDegraded: true } : {})
});

test('a run digests exactly the uncovered comments, pays once for each, and leaves everything in place when it cannot', async () => {
	const storedArb = fc.record({ entry: entryArb, state: fc.constantFrom('pending', 'pending', 'pending', 'pending', 'digested', 'reply', 'foreign') });
	const priorArb = fc.record({ windowEnd: instantArb, status: fc.constantFrom('complete', 'complete', 'dry-run'), channelId: fc.constantFrom('UC1', 'UC1', 'UC2') });
	await fc.assert(
		fc.asyncProperty(fc.array(storedArb, { maxLength: 8 }), fc.array(priorArb, { maxLength: 3 }), settingsArb, fc.constantFrom(...(Object.keys(FUNDING) as (keyof typeof FUNDING)[])), fc.constantFrom(false, false, true), async (stored, prior, settings, funding, tight) => {
			const { mergeBroken, ...preferences } = settings;
			const sources = stored.map(({ entry }, index) => sourceOf(entry, index));
			const batch = oldestFirst(sources.filter((_, index) => stored[index].state === 'pending'));
			const { org, pays, period } = FUNDING[funding];
			const short = tight && pays && batch.length > 1;
			const budget = short ? batch.length - 1 : 50;
			const before = await reset(preferences, funding === 'credits' ? { ...org, creditsRemaining: budget } : org);
			// The others have a paid period, which only a subscriber may spend; a lifetime plan needs none.
			if (period) await testDb().db.insert(stripeSubscriptionPeriods).values({ ...PERIOD, includedCredits: budget });
			await store(sources.map((source, index) => ({ ...source, ...(stored[index].state === 'foreign' ? { channelId: 'UC2' } : {}), parentId: stored[index].state === 'reply' ? 'parent' : null, feedbackDigestedAt: stored[index].state === 'digested' ? EPOCH : null })));
			if (prior.length) await testDb().db.insert(feedbackDigests).values(prior.map((row) => ({ ...row, windowStart: EPOCH })));
			const start = await world();
			const classifier = stubClassifier({ mergeBroken });

			const result = await generateFeedbackDigest('UC1', { force: true });

			const after = await world();
			const added = after.digests.slice(prior.length);
			if (batch.length === 0) {
				// Nothing to read still counts as an evaluation, or the weekly rotation would never move on.
				expect(result).toEqual({ status: 'empty' });
				expect(after).toEqual({ ...start, channel: after.channel, channels: after.channels });
				expect(after.channel).toEqual({ ...before, feedbackLastDigestAt: expect.any(String) });
				expect(classifier.fetch.mock.calls).toEqual([]);
			} else {
				const since = prior.filter((row) => row.status === 'complete' && row.channelId === 'UC1').map((row) => row.windowEnd).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? EPOCH;
				const window = { windowStart: Date.parse(since) <= Date.parse(batch[0].publishedAt) ? since : batch[0].publishedAt, windowEnd: batch.at(-1)!.publishedAt };
				const analysis = analysisOf(batch, settings);
				const paid = pays ? batch.length : 0;
				if (short || analysis.classified === 0) {
					const outcome = short ? { status: 'deferred', reason: 'credits' } : { status: 'failed', reason: 'error' };
					expect(result).toEqual(outcome);
					expect(added).toEqual([expect.objectContaining({ ...window, status: outcome.status, error: outcome.reason, channelId: 'UC1' })]);
					expect(after).toMatchObject({ channels: start.channels, comments: start.comments, findings: [], evidence: [] });
					if (short) expect(classifier.fetch).not.toHaveBeenCalled();
					expect(stopped()).toEqual([{ channelId: 'UC1', phase: short ? 'billing' : 'classification', elapsedMs: expect.any(Number), remainingMs: null, batchSize: batch.length }]);
				} else {
					expect(added).toEqual([expect.objectContaining({ ...window, status: 'complete', channelId: 'UC1', creditsUsed: pays ? paid : null })]);
					expect(result).toEqual(resultOf(analysis, added[0].id, paid));
					expectStoredAnalysis(after, added[0].id, analysis);
					const covered = new Set(batch.map(({ id }) => id));
					expect(after.comments).toEqual(start.comments.map((row) => (covered.has(row.id) ? { ...row, feedbackDigestedAt: expect.any(String) } : row)));
					expect(after.channel).toEqual({ ...before, feedbackLastDigestAt: expect.any(String) });
					expect(classifier.classified.toSorted()).toEqual(batch.map(({ text }) => text).toSorted());
					// A category that cannot reach a finding is never worth a merge request.
					expect(classifier.merged).toHaveLength(analysis.merges);
					const key = org.plan === 'lifetime' ? 'decrypted:org' : 'deployment-key';
					for (const [, init] of classifier.fetch.mock.calls) expect(init.headers).toMatchObject({ Authorization: `Bearer ${key}` });
					expect(stopped()).toEqual([]);
				}
				expect(after.charges).toEqual(short || paid === 0 ? [] : batch.map(({ id }) => id).sort());
				expect(after.chargedFor).toEqual(after.charges.length ? ['feedback'] : []);
				expect(after.credits).toBe(start.credits === null ? null : start.credits! - after.charges.length);
				expect((await testDb().db.select().from(stripeSubscriptionPeriods).all()).map(({ consumedCredits }) => consumedCredits)).toEqual(period ? [after.charges.length] : []);
			}
		}),
		{ numRuns: 250 }
	);
});

test('a charge that cannot be recorded takes nothing, even from a caller that carries on', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('credits', 'hosted plan', 'subscription'), fc.integer({ min: 1, max: 20 }), fc.boolean(), async (funding, size, nested) => {
			await reset({}, FUNDING[funding].org);
			await testDb().db.insert(stripeSubscriptionPeriods).values({ ...PERIOD, includedCredits: 10 });
			const held = async () => [await testDb().db.select().from(organizations).all(), await testDb().db.select().from(stripeSubscriptionPeriods).all()];
			const before = await held();
			await testDb().client.execute(`CREATE TRIGGER fail_charge BEFORE INSERT ON credit_transactions BEGIN SELECT RAISE(ABORT, 'charge failed'); END`);
			try {
				const charge = (handle: ledger.LedgerHandle) => expect(ledger.consumeCreditsBulk(handle, 'org-1', 'feedback', Array.from({ length: size }, (_, index) => `c${index}`))).rejects.toThrow();
				await (nested ? testDb().db.transaction(charge) : charge(testDb().db));
			} finally {
				await testDb().client.execute('DROP TRIGGER fail_charge');
			}
			expect(await held()).toEqual(before);
		}),
		{ numRuns: 100 }
	);
});

const plain = (index: number, publishedAt = toIso(Date.UTC(2026, 0, 1) + index * 1000)): Source => ({ id: `c${String(index).padStart(4, '0')}`, text: commentText({ category: 'none', claim: '', hasAbuse: false }, index), publishedAt });

test('a backlog drains oldest first in capped batches, at a constant query cost, and stays due until it is empty', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: DIGEST_COMMENT_CAP + 1, max: 2 * DIGEST_COMMENT_CAP + 5 }), fc.boolean(), async (size, sameInstant) => {
			await reset();
			// Comments sharing one instant are the hard case: no time window can split them.
			const backlog = Array.from({ length: size }, (_, index) => plain(index, sameInstant ? BOUNDARY : undefined));
			await store(backlog.toReversed());
			let left = size;
			const costs = new Set<number>();
			while (left > 0) {
				const { fetch, classified } = stubClassifier();
				const { value, count } = await countDbStatements(testDb().db, () => generateFeedbackDigest('UC1', { force: true }));
				const batch = Math.min(left, DIGEST_COMMENT_CAP);
				expect(value).toMatchObject({ status: 'complete', commentsClassified: batch, creditsUsed: batch });
				expect(classified.toSorted()).toEqual(backlog.slice(size - left, size - left + batch).map(({ text }) => text).toSorted());
				expect(fetch).toHaveBeenCalledTimes(batch);
				left -= batch;
				costs.add(count);
				const { channel } = await world();
				expect(channel!.feedbackLastDigestAt !== null).toBe(left === 0);
				expect(await digestDue(channel!)).toBe(left > 0);
			}
			expect(costs.size).toBe(1);
			const { digests, charges } = await world();
			expect(digests.map(({ status }) => status)).toEqual(Array(Math.ceil(size / DIGEST_COMMENT_CAP)).fill('complete'));
			expect(charges).toHaveLength(size);
			// Only a failed attempt that has to be cleared costs more.
			await store([plain(size)]);
			await testDb().db.insert(feedbackDigests).values({ channelId: 'UC1', windowStart: BOUNDARY, windowEnd: BOUNDARY, status: 'failed' });
			stubClassifier();
			const { count: clearing } = await countDbStatements(testDb().db, () => generateFeedbackDigest('UC1', { force: true }));
			expect(clearing).toBeGreaterThan([...costs][0]);
		}),
		{ numRuns: 100 }
	);
}, 60_000);

test('retries never pay twice, and keep a single status row at its first window until a run succeeds', async () => {
	const attemptArb = fc.constantFrom('fails', 'short', 'late');
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.array(attemptArb, { minLength: 1, maxLength: 4 }), fc.boolean(), async (size, attempts, history) => {
			await reset(history ? { feedbackHistoryBoundary: BOUNDARY, feedbackHistoryScanId: 'scan' } : {}, { creditsRemaining: 10 });
			// Previews and finished digests are history, not attempt state: no run may touch them.
			const kept = ['complete', 'dry-run', 'dry-run-pending', 'dry-run-failed'].map((status) => ({ channelId: 'UC1', windowStart: BOUNDARY, windowEnd: BOUNDARY, status }));
			await testDb().db.insert(feedbackDigests).values(kept);
			const [stale] = await testDb().db.insert(feedbackDigests).values({ ...kept[0], status: 'failed', windowStart: '2024-05-05T00:00:00.000Z' }).returning();
			const [finding] = await testDb().db.insert(feedbackFindings).values({ digestId: stale.id, category: 'question', summary: 'stale', supporterCount: 1 }).returning();
			await testDb().db.insert(findingEvidence).values({ findingId: finding.id, commentId: 'gone', sanitizedExcerpt: 'stale', hasAbuse: 0 });
			const other = { ...kept[0], channelId: 'UC2', status: 'failed' };
			await testDb().db.insert(feedbackDigests).values(other);

			const batch = Array.from({ length: size }, (_, index) => plain(index));
			if (history) servePage(batch);
			else await store(batch);
			let paid = false;
			for (const attempt of attempts) {
				stubClassifier();
				if (attempt === 'fails') vi.stubGlobal('fetch', async () => new Response('denied', { status: 403 }));
				await testDb().db.update(organizations).set({ creditsRemaining: attempt === 'short' && !paid ? size - 1 : 10 });
				const result = await generateFeedbackDigest('UC1', { force: true, deadline: attempt === 'late' ? Date.now() - 1 : undefined });
				const reason = attempt === 'fails' ? 'error' : attempt === 'late' ? 'deadline' : 'credits';
				if (attempt === 'short' && paid) {
					// Already paid for: the retry goes through on an empty balance, so it is the success below.
					expect(result).toMatchObject({ status: 'complete', creditsUsed: size });
					break;
				}
				paid ||= attempt === 'fails';
				expect(result).toEqual({ status: attempt === 'fails' ? 'failed' : 'deferred', reason, ...(history ? { historyRemaining: true } : {}) });
				const { digests, charges, findings, evidence } = await world();
				expect(digests.filter(({ channelId }) => channelId === 'UC1').slice(kept.length)).toEqual([expect.objectContaining({ status: result.status, error: reason, windowStart: stale.windowStart, windowEnd: stale.windowEnd })]);
				expect(charges).toHaveLength(paid ? size : 0);
				expect([findings, evidence]).toEqual([[], []]);
			}
			stubClassifier();
			await testDb().db.update(organizations).set({ creditsRemaining: 10 });
			await generateFeedbackDigest('UC1', { force: true });
			const { digests, charges } = await world();
			expect(digests.filter(({ channelId }) => channelId === 'UC1').map(({ status }) => status)).toEqual([...kept.map(({ status }) => status), 'complete']);
			expect(digests.filter(({ channelId }) => channelId === 'UC2')).toMatchObject([other]);
			expect(charges).toEqual(batch.map(({ id }) => (history ? `${id}#scan` : id)));
		}),
		{ numRuns: 100 }
	);
});

test('a history scan rereads the requested page, pays per scan, and keeps the snapshot of what it read', async () => {
	const pageArb = fc.array(fc.record({ entry: entryArb, digested: fc.boolean(), snapshot: fc.constantFrom(null, 'this-scan', 'other-scan', 'unscoped', 'other-channel') }), { maxLength: 6 });
	await fc.assert(
		fc.asyncProperty(pageArb, settingsArb, fc.constantFrom('scan', null), fc.constantFrom(null, 'page-2'), async (page, settings, scanId, nextPageToken) => {
			const { mergeBroken, ...preferences } = settings;
			const live = { cursor: BOUNDARY, nextPageToken: 'live', scanCursor: 'live', feedbackLastDigestAt: BOUNDARY };
			const before = await reset({ ...preferences, ...live, feedbackCadence: 'manual', feedbackHistoryBoundary: BOUNDARY, feedbackHistoryPageToken: 'page-1', feedbackHistoryScanId: scanId });
			const sources = page.map(({ entry }, index) => sourceOf(entry, index));
			// History pages arrive already cut to what is stored.
			const read = sources.map((source) => ({ ...source, text: source.text.slice(0, 500) }));
			await store(sources.map((source, index) => ({ ...source, text: 'stored', feedbackDigestedAt: page[index].digested ? EPOCH : null })));
			const scans = { 'this-scan': scanId, 'other-scan': 'older', unscoped: null, 'other-channel': scanId };
			for (const [index, { snapshot }] of page.entries()) if (snapshot) await testDb().db.insert(feedbackHistoryComments).values({ id: `c${index}`, channelId: snapshot === 'other-channel' ? 'UC2' : 'UC1', text: 'old words', publishedAt: EPOCH, scanId: scans[snapshot] });
			const start = await world();
			servePage(sources, nextPageToken);
			stubClassifier({ mergeBroken });
			// A scan the owner asked for repeats everything but its own work; an older kind of scan skips all covered comments.
			const covered = (index: number) => {
				const row = start.history.find(({ id, channelId }) => id === `c${index}` && channelId === 'UC1');
				return scanId ? row?.scanId === scanId : row !== undefined || page[index].digested;
			};
			const batch = oldestFirst(read.filter((_, index) => !covered(index)));

			const result = await generateFeedbackDigest('UC1');

			expect(mocks.fetchNewComments.mock.calls).toEqual([['UC1', 'access-token', BOUNDARY, { maxPages: 1, pageToken: 'page-1', deadline: undefined }]]);
			const after = await world();
			const analysis = analysisOf(batch, settings);
			if (batch.length > 0 && analysis.classified === 0) {
				expect(result).toEqual({ status: 'failed', reason: 'error', historyRemaining: true });
				expect(after).toMatchObject({ channels: start.channels, comments: start.comments, history: start.history });
			} else {
				const checkpoint = nextPageToken ? { feedbackHistoryPageToken: nextPageToken } : { feedbackHistoryBoundary: null, feedbackHistoryPageToken: null, feedbackHistoryScanId: null };
				expect(after.channel).toEqual({ ...before, ...checkpoint });
				if (batch.length === 0) {
					expect(result).toEqual({ status: 'empty', historyRemaining: nextPageToken !== null });
					expect(after).toEqual({ ...start, channel: after.channel, channels: after.channels });
				} else {
					expect(result).toEqual({ ...resultOf(analysis, after.digests[0].id, batch.length), historyRemaining: nextPageToken !== null });
					expect(after.digests).toMatchObject([{ status: 'complete', windowStart: batch[0].publishedAt, windowEnd: batch.at(-1)!.publishedAt }]);
					expectStoredAnalysis(after, after.digests[0].id, analysis);
					expect(after.charges).toEqual(batch.map(({ id }) => (scanId ? `${id}#${scanId}` : id)).sort());
					// Moderation outcomes stand; only the coverage marker moves.
					const ids = new Set(batch.map(({ id }) => id));
					expect(after.comments.map(({ feedbackDigestedAt, ...row }) => row)).toEqual(start.comments.map(({ feedbackDigestedAt, ...row }) => row));
					for (const [index, row] of after.comments.entries()) expect(row.feedbackDigestedAt === start.comments[index].feedbackDigestedAt).toBe(!ids.has(row.id));
					expect(after.history.map(({ id, channelId, text, publishedAt, scanId: scan }) => ({ id, channelId, text, publishedAt, scan }))).toEqual(
						read.flatMap((source) => {
							const old = start.history.find(({ id }) => id === source.id);
							const refreshed = ids.has(source.id) || scanId === null;
							return refreshed ? [{ ...source, channelId: old?.channelId ?? 'UC1', scan: scanId }] : [{ ...source, text: old!.text, publishedAt: old!.publishedAt, channelId: old!.channelId, scan: old!.scanId }];
						})
					);
				}
			}
		}),
		{ numRuns: 200 }
	);
});

test('an unreadable history page leaves the checkpoint alone and never repeats the provider error to the owner', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(new Error('secret-token'), new DeadlineExceededError()), fc.integer({ min: 1, max: 3 }), async (cause, attempts) => {
			await reset({ feedbackHistoryBoundary: BOUNDARY, feedbackHistoryPageToken: 'page-1' });
			const start = await world();
			const late = cause instanceof DeadlineExceededError;
			mocks.fetchNewComments.mockRejectedValue(cause);
			const outcome = late ? { status: 'deferred', reason: 'deadline' } : { status: 'failed', reason: 'history-fetch' };
			for (let attempt = 0; attempt < attempts; attempt++) expect(await generateFeedbackDigest('UC1')).toEqual({ ...outcome, historyRemaining: true });
			const after = await world();
			expect(after).toEqual({ ...start, digests: [expect.objectContaining({ status: outcome.status, error: outcome.reason, windowStart: BOUNDARY })] });
			expect(logs[2].mock.calls).toEqual(Array(attempts).fill([expect.any(String), 'UC1', cause]));
		}),
		{ numRuns: 100 }
	);
});

const race = async (change: Partial<Channel> | 'deleted') => {
	if (change === 'deleted') await testDb().db.delete(channels).where(eq(channels.id, 'UC1'));
	else await testDb().db.update(channels).set(change).where(eq(channels.id, 'UC1'));
	return world();
};

test('a channel deleted, moved, or replanted mid-run keeps nothing from the outdated run', async () => {
	const changeArb = fc.constantFrom<Partial<Channel> | 'deleted'>('deleted', { orgId: 'org-2' }, { leaseExpiresAt: '2100-01-01T00:00:00.000Z' }, { feedbackHistoryBoundary: '2024-01-01T00:00:00.000Z' }, { feedbackHistoryPageToken: 'moved' }, { feedbackHistoryScanId: 'replanted' });
	const stateArb = fc.record({ leaseExpiresAt: fc.constantFrom(null, '2099-01-01T00:00:00.000Z'), feedbackHistoryPageToken: fc.constantFrom(null, 'page-1'), feedbackHistoryScanId: fc.constantFrom(null, 'scan') });
	await fc.assert(
		fc.asyncProperty(changeArb, stateArb, fc.constantFrom('classifying', 'fetching an empty page', 'fetching an unreadable page'), async (change, state, moment) => {
			await reset({ ...state, feedbackHistoryBoundary: BOUNDARY });
			let changed: Awaited<ReturnType<typeof world>> | undefined;
			const strike = async () => {
				changed ??= await race(change);
			};
			mocks.fetchNewComments.mockImplementation(async () => {
				if (moment !== 'classifying') await strike();
				if (moment === 'fetching an unreadable page') throw new Error('unreadable');
				return { comments: moment === 'classifying' ? [plain(1)] : [], nextPageToken: null, reachedCursor: true };
			});
			stubClassifier({ beforeReply: strike });

			const result = await generateFeedbackDigest('UC1');

			const reason = { classifying: 'error', 'fetching an empty page': 'history-checkpoint', 'fetching an unreadable page': 'history-fetch' }[moment];
			expect(result).toEqual({ status: 'failed', reason, historyRemaining: true });
			expect(await world()).toEqual({ ...changed!, charges: expect.any(Array), credits: expect.any(Number) });
			// Both the failure and the refused status row are in the log.
			expect(logs[2]).toHaveBeenCalledTimes(2);
		}),
		{ numRuns: 150 }
	);
});

test('a channel deleted during a stored digest leaves no digest behind', async () => {
	// One comment, a few, or more than one batch holds.
	const sizeArb = fc.oneof(fc.integer({ min: 1, max: 3 }), fc.constant(DIGEST_COMMENT_CAP + 1));
	await fc.assert(
		fc.asyncProperty(sizeArb, async (size) => {
			await reset();
			await store(Array.from({ length: size }, (_, index) => plain(index)));
			let changed: Awaited<ReturnType<typeof world>> | undefined;
			stubClassifier({
				beforeReply: async () => {
					changed ??= await race('deleted');
				}
			});
			expect(await generateFeedbackDigest('UC1', { force: true })).toEqual({ status: 'failed', reason: 'error' });
			expect(await world()).toEqual({ ...changed!, charges: expect.any(Array), credits: expect.any(Number) });
		})
	);
}, 180_000);

test('a run that would reach the write without its reserve stops first, and one that is already late spends nothing', async () => {
	const base = Date.now();
	const leftArb = fc.oneof(fc.constantFrom(4_999, 5_000, 5_001), fc.integer({ min: 1, max: 9_000 }));
	await fc.assert(
		fc.asyncProperty(leftArb, fc.boolean(), fc.constantFrom('stored', 'history', 'preview'), async (left, merges, mode) => {
			await reset(mode === 'history' ? { feedbackHistoryBoundary: BOUNDARY } : {});
			const batch = [0, 1, 2].map((index) => ({ ...plain(index), text: commentText({ category: merges ? 'question' : 'none', claim: 'more maps', hasAbuse: false }, index) }));
			if (mode === 'stored') await store(batch);
			else servePage(batch);
			const digestId = mode === 'preview' ? await startFeedbackPreview('UC1', { boundary: BOUNDARY }) : 0;
			const start = await world();
			const run = (deadline: number) => (mode === 'preview' ? runFeedbackPreview('UC1', digestId, { boundary: BOUNDARY, deadline }).then(() => 'complete', (cause) => cause) : generateFeedbackDigest('UC1', { force: true, deadline }).then((result) => (result.status === 'complete' ? 'complete' : result)));
			const clock = vi.spyOn(Date, 'now').mockReturnValue(base);

			const late = stubClassifier();
			expect(await run(base - 1)).toEqual(mode === 'preview' ? expect.any(DeadlineExceededError) : { status: 'deferred', reason: 'deadline', ...(mode === 'history' ? { historyRemaining: true } : {}) });
			expect(late.fetch).not.toHaveBeenCalled();
			expect(await world()).toMatchObject({ charges: [], credits: start.credits, channels: start.channels, comments: start.comments });

			for (const log of logs) log.mockClear();
			const deadline = base + 20_000;
			const classifier = stubClassifier({ beforeReply: () => clock.mockReturnValue(deadline - left) });
			const outcome = await run(deadline);
			clock.mockRestore();
			// The merge request gets no time at all unless the reserve is fully intact.
			const completes = merges ? left > 5_000 : left >= 5_000;
			expect(outcome === 'complete').toBe(completes);
			expect(classifier.merged).toHaveLength(merges && left > 5_000 ? 1 : 0);
			if (!completes) {
				const after = await world();
				expect(after).toMatchObject({ channels: start.channels, comments: start.comments, history: [], findings: [], evidence: [] });
				if (mode === 'preview') {
					expect(after.digests).toEqual(start.digests);
				} else {
					expect(after.digests).toMatchObject([{ status: 'deferred', error: 'deadline' }]);
					expect(stopped()).toEqual([{ channelId: 'UC1', phase: merges ? 'clustering' : 'write-reserve', elapsedMs: 20_000 - left, remainingMs: left, batchSize: 3 }]);
				}
			}
		}),
		{ numRuns: 120 }
	);
});

test('a paused, disabled, dry-run or not-yet-due channel is left untouched, and only a forced run ignores the schedule', async () => {
	await fc.assert(
		fc.asyncProperty(fc.record({ active: fc.constantFrom(0, 1, 1), feedbackEnabled: fc.constantFrom(0, null, 1, 1), envDry: fc.boolean(), forceDry: fc.boolean(), force: fc.boolean(), history: fc.boolean() }), async ({ active, feedbackEnabled, envDry, forceDry, force, history }) => {
			mocks.env.DRY_RUN = String(envDry);
			await reset({ active, feedbackEnabled, feedbackCadence: 'manual', feedbackHistoryBoundary: history ? BOUNDARY : null });
			servePage([]);
			const start = await world();
			const result = await generateFeedbackDigest('UC1', { force, forceDryRun: forceDry });
			const expected = envDry || forceDry ? { status: 'dry-run' } : !active ? { status: 'skipped', reason: 'inactive' } : feedbackEnabled !== 1 ? { status: 'skipped', reason: 'disabled' } : force || history ? null : { status: 'skipped', reason: 'cadence' };
			if (!expected) {
				expect(result).toMatchObject({ status: 'empty' });
			} else {
				expect(result).toEqual(expected);
				expect(await world()).toEqual(start);
				expect(mocks.fetchNewComments).not.toHaveBeenCalled();
				expect(logs[0]).toHaveBeenCalledTimes(expected.status === 'dry-run' ? 1 : 0);
				expect(stopped()).toEqual([]);
			}
		})
	);
});

test('a misconfigured or unreadable run fails loudly, names the stage it reached, and covers nothing', async () => {
	const cause = new Error('database read unavailable');
	const { db } = testDb();
	const cases: Array<{ phase: string; batchSize: number; thrown?: string; arrange: () => unknown }> = [
		{ phase: 'load', batchSize: 0, thrown: 'channel not found: UC1', arrange: () => db.delete(channels) },
		{ phase: 'gate', batchSize: 0, thrown: 'DRY_RUN must be true or false', arrange: () => (mocks.env.DRY_RUN = 'yes') },
		{ phase: 'gate', batchSize: 0, thrown: 'DRY_RUN must be true or false', arrange: () => delete mocks.env.DRY_RUN },
		{
			phase: 'selection', batchSize: 0, thrown: cause.message, arrange: () => {
				const select = db.select.bind(db);
				vi.spyOn(db, 'select').mockImplementation(((fields: object) => {
					if (fields && 'text' in fields) throw cause;
					return select(fields as never);
				}) as never);
			}
		},
		{ phase: 'key-resolution', batchSize: 1, arrange: () => db.update(organizations).set({ plan: 'lifetime' }) },
		{ phase: 'metering', batchSize: 1, thrown: cause.message, arrange: () => vi.spyOn(ledger, 'orgIsMetered').mockRejectedValue(cause) }
	];
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...cases), async ({ phase, batchSize, thrown, arrange }) => {
			mocks.env.DRY_RUN = 'false';
			await reset();
			await store([plain(1)]);
			await arrange();
			const { fetch } = stubClassifier();
			const outcome = await generateFeedbackDigest('UC1', { force: true }).catch((error: Error) => error.message);
			vi.restoreAllMocks();
			const log = logs[0].mock.calls;
			logs = quiet();
			expect(outcome).toEqual(thrown ?? { status: 'failed', reason: 'no-key' });
			expect(log).toEqual([['feedback digest stopped:', { channelId: 'UC1', phase, elapsedMs: expect.any(Number), remainingMs: null, batchSize }]]);
			const after = await world();
			expect(after.comments).toMatchObject([{ feedbackDigestedAt: null }]);
			expect(after.charges).toEqual([]);
			// A missing organization key is the owner's to fix, so it also shows on the page.
			expect(after.digests).toEqual(thrown ? [] : [expect.objectContaining({ status: 'failed', error: 'scoring' })]);
			expect(fetch).not.toHaveBeenCalled();
		})
	);
}, 180_000);

test('an organization upgraded to unlimited mid-run owes nothing and is not held for credits', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 6 }), async (size) => {
			await reset({}, { creditsRemaining: 0, plan: 'metered' });
			await testDb().db.insert(stripeSubscriptionPeriods).values({ ...PERIOD, includedCredits: 0 });
			await store(Array.from({ length: size }, (_, index) => plain(index + 1)));
			stubClassifier();
			const metered = ledger.orgIsMetered;
			const upgrade = vi.spyOn(ledger, 'orgIsMetered').mockImplementation(async (orgId) => {
				const answer = await metered(orgId);
				await testDb().db.update(organizations).set({ plan: 'lifetime' });
				return answer;
			});
			try {
				expect(await generateFeedbackDigest('UC1', { force: true })).toMatchObject({ status: 'complete', creditsUsed: 0 });
				expect((await world()).charges).toEqual([]);
			} finally {
				upgrade.mockRestore();
			}
		})
	);
}, 180_000);

test('a preview stores what it found as its own row, and spends no credits, coverage or checkpoint', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(entryArb, { maxLength: 6 }), settingsArb, fc.constantFrom(null, 'page-2'), fc.boolean(), async (entries, settings, nextPageToken, enabled) => {
			const { mergeBroken, ...preferences } = settings;
			// A preview is how an owner tries feedback out, so it runs before feedback is turned on.
			await reset({ ...preferences, feedbackEnabled: enabled ? 1 : null });
			await seedChannel({ id: 'UC2' });
			const sources = entries.map(sourceOf);
			const batch = oldestFirst(sources.map((source) => ({ ...source, text: source.text.slice(0, 500) })));
			servePage(sources, nextPageToken);
			const plantedAt = Date.now();
			const digestId = await startFeedbackPreview('UC1', { boundary: BOUNDARY });
			const neighbour = await startFeedbackPreview('UC2', { boundary: BOUNDARY });
			const start = await world();
			expect(start.digests[0]).toMatchObject({ id: digestId, channelId: 'UC1', status: 'dry-run-pending', windowStart: BOUNDARY, commentsClassified: 0, creditsUsed: null });
			expect(Date.parse(start.digests[0].windowEnd)).toBeGreaterThanOrEqual(plantedAt);
			expect(mocks.fetchNewComments).not.toHaveBeenCalled();
			stubClassifier({ mergeBroken });
			const analysis = analysisOf(batch, settings);

			const outcome = await runFeedbackPreview('UC1', digestId, { boundary: BOUNDARY }).catch((cause: Error) => cause);

			const after = await world();
			expect(after).toMatchObject({ channels: start.channels, comments: [], history: [], charges: [], credits: start.credits });
			expect(after.digests.find(({ id }) => id === neighbour)).toEqual(start.digests[1]);
			if (batch.length > 0 && analysis.classified === 0) {
				expect(outcome).toEqual(new Error(`classification failed for all ${batch.length} preview comments`));
				expect(after).toMatchObject({ findings: [], digests: [{ id: digestId, status: 'dry-run-failed', error: 'preview' }, {}] });
			} else {
				expect(after.digests[0]).toMatchObject({ status: 'dry-run', windowStart: BOUNDARY, windowEnd: batch.at(-1)?.publishedAt ?? start.digests[0].windowEnd, creditsUsed: null });
				expectStoredAnalysis(after, digestId, analysis);
				// The page shows exactly what was stored.
				expect(outcome).toEqual({
					commentsClassified: analysis.classified, commentsFailed: analysis.failed, pooled: analysis.pooled, hasMore: nextPageToken !== null, ...(analysis.degraded ? { clusteringDegraded: true } : {}),
					findings: after.findings.map(({ id, category, summary, supporterCount }) => ({ category, summary, supporterCount, evidence: after.evidence.filter(({ findingId }) => findingId === id).map(({ sanitizedExcerpt, hasAbuse }) => ({ sanitizedExcerpt, hasAbuse })) }))
				});
			}
		}),
		{ numRuns: 150 }
	);
});

const LEASE = '2099-01-01T00:00:00.000Z';
const CLAIM = { orgId: 'org-1', refreshTokenEnc: 'enc', leaseExpiresAt: LEASE };

test('a preview is only planted for the active channel its claim was made on', async () => {
	type Case = { change: Partial<Channel> | 'deleted' | null; message?: string };
	const caseArb: fc.Arbitrary<Case> = fc.oneof(
		fc.constant<Case>({ change: null }),
		fc.constant<Case>({ change: 'deleted', message: 'channel not found: UC1' }),
		fc.constant<Case>({ change: { active: 0 }, message: 'channel is paused' }),
		fc.string().map((token): Case => ({ change: { refreshTokenEnc: `reconnected ${token}` }, message: 'changed under the dry-run claim' }))
	);
	await fc.assert(
		fc.asyncProperty(caseArb, async ({ change, message }) => {
			await reset({ leaseExpiresAt: LEASE });
			if (change) await race(change);
			const planted = startFeedbackPreview('UC1', { boundary: BOUNDARY, claim: CLAIM });
			if (message) {
				await expect(planted).rejects.toThrow(message);
				expect((await world()).digests).toEqual([]);
			} else {
				const digestId = await planted;
				expect(digestId).toBe((await world()).digests[0].id);
			}
		})
	);
});

test('a preview that cannot run says why, fails its own pending row, and never touches any other row', async () => {
	const { db } = testDb();
	const setStatus = (status: string) => () => db.update(feedbackDigests).set({ status });
	const cases: Array<{ message: string; arrange: () => unknown; row?: string; channelId?: string; boundary?: string; fetches?: number }> = [
		{ message: 'channel not found: UC1', arrange: () => race('deleted') },
		{ message: 'channel is paused', arrange: () => race({ active: 0 }) },
		{ message: 'changed under the dry-run claim', arrange: () => race({ refreshTokenEnc: 'reconnected' }) },
		{ message: 'no OpenAI key', arrange: () => db.update(organizations).set({ plan: 'lifetime' }) },
		{ message: 'boundary mismatch', arrange: () => {}, boundary: EPOCH },
		{ message: 'youtube down', arrange: () => mocks.fetchNewComments.mockRejectedValue(new Error('youtube down')), fetches: 1 },
		// Another runner finished the row while this one was still reading.
		{ message: 'left pending state mid-run', arrange: () => stubClassifier({ beforeReply: setStatus('dry-run') }), row: 'dry-run', fetches: 1 },
		{ message: 'not found for channel UC2', arrange: () => {}, row: 'dry-run-pending', channelId: 'UC2' },
		...['dry-run', 'dry-run-failed', 'failed', 'complete'].map((status) => ({ message: `is ${status}, not pending`, arrange: setStatus(status), row: status }))
	];
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...cases), async ({ message, arrange, row = 'dry-run-failed', channelId = 'UC1', boundary = BOUNDARY, fetches = 0 }) => {
			await reset({ leaseExpiresAt: LEASE });
			await seedChannel({ id: 'UC2', leaseExpiresAt: LEASE });
			servePage([plain(1)]);
			stubClassifier();
			const digestId = await startFeedbackPreview('UC1', { boundary: BOUNDARY, claim: CLAIM });
			await arrange();
			await expect(runFeedbackPreview(channelId, digestId, { boundary, claim: CLAIM })).rejects.toThrow(message);
			const { digests, findings } = await world();
			expect(digests).toMatchObject([{ id: digestId, status: row, error: row === 'dry-run-failed' && !message.includes(row) ? 'preview' : null }]);
			expect(findings).toEqual([]);
			expect(mocks.fetchNewComments).toHaveBeenCalledTimes(fetches);
			expect(logs[2].mock.calls.at(-1)).toEqual([expect.any(String), channelId, digestId, expect.objectContaining({ message: expect.stringContaining(message) })]);
		}),
		{ numRuns: 150 }
	);
}, 180_000);

test('a preview failure that cannot be recorded is logged and still reported to the caller', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string(), fc.string(), async (why, whyMark) => {
			await reset();
			const digestId = await startFeedbackPreview('UC1', { boundary: BOUNDARY });
			const [cause, markCause] = [new Error(`youtube down ${why}`), new Error(`database is read-only ${whyMark}`)];
			mocks.fetchNewComments.mockRejectedValue(cause);
			const update = vi.spyOn(testDb().db, 'update').mockImplementation(() => {
				throw markCause;
			});
			try {
				await expect(runFeedbackPreview('UC1', digestId, { boundary: BOUNDARY })).rejects.toBe(cause);
				expect(logs[2].mock.calls).toEqual([[expect.any(String), 'UC1', digestId, cause], [expect.any(String), digestId, markCause]]);
			} finally {
				update.mockRestore();
			}
		})
	);
});

test('a digest is due on its cadence, and a requested history scan is always due', async () => {
	const now = Date.UTC(2030, 0, 1);
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(null, 'weekly', 'manual', 'per_100', 'monthly'), fc.option(fc.oneof(fc.constantFrom(0, 1, -1), fc.integer({ min: -WEEK_MS, max: WEEK_MS })), { nil: null }), fc.boolean(), async (feedbackCadence, late, history) => {
			for (const log of logs) log.mockClear();
			const channel = { id: 'UC1', feedbackCadence, feedbackHistoryBoundary: history ? BOUNDARY : null, feedbackLastDigestAt: late === null ? null : toIso(now - WEEK_MS - late) } as Channel;
			const weekly = late === null || late >= 0;
			expect(await digestDue(channel, now)).toBe(history || (feedbackCadence === 'manual' || feedbackCadence === 'per_100' ? false : weekly));
			// An unknown cadence is treated as weekly, and the server log says so.
			expect(logs[2].mock.calls).toEqual(feedbackCadence === 'monthly' && !history ? [[expect.stringMatching(/UC1.*monthly/)]] : []);
		})
	);
	expect(await digestDue({ id: 'UC1', feedbackLastDigestAt: toIso(Date.now()) } as Channel)).toBe(false);
});

test('the per-100 cadence is due at one hundred uncovered comments, however old they are', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: PER_100_COUNT - 2, max: PER_100_COUNT + 2 }), fc.nat({ max: 3 }), isoTimestampArb, async (pending, digested, publishedAt) => {
			const channel = await reset({ feedbackCadence: 'per_100', feedbackLastDigestAt: '2034-01-01T00:00:00.000Z' });
			await store(Array.from({ length: pending + digested }, (_, index) => ({ ...plain(index, publishedAt), feedbackDigestedAt: index < pending ? null : EPOCH })));
			expect(await digestDue(channel)).toBe(pending >= 100);
		}),
		{ numRuns: 100 }
	);
});

test('only known categories in the channel setting are enabled, and no setting enables them all', () => {
	fc.assert(
		fc.property(fc.array(fc.constantFrom(...CATEGORIES, 'none', 'praise', '')), (setting) => {
			expect(enabledCategories({ feedbackCategories: setting.join(',') } as Channel)).toEqual(setting.join(',') === '' ? CATEGORIES : setting.filter((category) => (CATEGORIES as readonly string[]).includes(category)));
			expect(enabledCategories({ feedbackCategories: null } as Channel)).toEqual(CATEGORIES);
		})
	);
});
