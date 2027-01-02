import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: { MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' } as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { TEST_OWNER, countDbStatements, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { isoTimestampArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { channels, comments, feedbackDigests, feedbackFindings, feedbackHistoryComments, findingEvidence, organizations } from '$lib/server/db/schema';
import { load } from './+page.server';

const TABLES = ['finding_evidence', 'feedback_findings', 'feedback_digests', 'feedback_history_comments', 'comments', 'channels', 'organizations', 'memberships', 'users', 'stripe_subscription_periods'];
setupTestDb(TABLES);
const PAGE = 25;
const STATUSES = ['complete', 'dry-run', 'failed', 'deferred', 'dry-run-pending', 'dry-run-failed'] as const;
type Status = (typeof STATUSES)[number];

interface Shown { id: number; status: Status }
interface Page {
	digests: Shown[];
	latest: Shown | null;
	selected: Shown | null;
	currentAttempt: Shown | null;
	previewAttempt: Shown | null;
	historyCursor: number | null;
	historyNext: number | null;
	findings: { id: number; summary: string; supporterCount: number; evidence: object[] }[];
	[key: string]: unknown;
}
const read = async (query = '', locals: object = { user: TEST_OWNER }, id = 'UC1') =>
	(await load({ params: { id }, locals, url: new URL(`http://localhost/channels/${id}/feedback${query}`) } as never)) as unknown as Page;

async function arrange(channel: Partial<typeof channels.$inferInsert> = {}, org: Partial<typeof organizations.$inferInsert> | null = {}) {
	await wipeTables(TABLES);
	if (org) await testDb().db.insert(organizations).values({ id: 'org-1', name: 'Org', creditsRemaining: 100, ...org });
	await testDb().db.insert(channels).values([{ id: 'UC1', userId: 'user-1', orgId: 'org-1', title: 'Mine', refreshTokenEnc: 'secret-grant', ...channel }]);
	await testDb().db.insert(channels).values([{ id: 'UC2', userId: 'user-1', orgId: 'org-1', title: 'Neighbour', refreshTokenEnc: 'secret-grant' }]);
}
async function addDigests(rows: { status: Status; channelId?: string }[]): Promise<number[]> {
	if (!rows.length) return [];
	// The same creation time everywhere: only the order of recording can sort them.
	const values = rows.map(({ status, channelId = 'UC1' }, index) => ({ id: index + 1, channelId, windowStart: '2025-01-01', windowEnd: '2026-01-01', status, createdAt: '2026-01-01T00:00:00.000Z' }));
	return (await testDb().db.insert(feedbackDigests).values(values).returning({ id: feedbackDigests.id })).map(({ id }) => id);
}

const finished = ({ status }: Shown) => status === 'complete' || status === 'dry-run';
const newest = (rows: Shown[]) => rows.at(-1) ?? null;
const rowsArb = (statuses: readonly Status[], maxLength: number) => fc.array(fc.record({ status: fc.constantFrom(...statuses), channelId: fc.constantFrom('UC1', 'UC1', 'UC1', 'UC1', 'UC2') }), { maxLength, size: 'max' });
// Long histories, and young channels that have no complete digest yet.
const historyArb = fc.oneof(rowsArb(['complete', 'complete', 'complete', ...STATUSES], 90), rowsArb(STATUSES.slice(1), 3));

test('paging lists every finished digest and whatever is newer than the last complete one, newest first, with the banners on every page', async () => {
	await fc.assert(
		fc.asyncProperty(historyArb, async (rows) => {
			await arrange();
			const ids = await addDigests(rows);
			const mine = rows.flatMap(({ status, channelId }, index) => (channelId === 'UC1' ? [{ id: ids[index], status }] : []));
			const latest = newest(mine.filter(({ status }) => status === 'complete'));
			const current = mine.filter(({ id }) => id > (latest?.id ?? 0));
			const listed: Shown[] = [];
			let query = '';
			let cursor: number | null = null;
			do {
				const page = await read(query);
				expect(page.historyCursor).toBe(cursor);
				expect(page.latest?.id ?? null).toBe(latest?.id ?? null);
				// Older pages must not hide what is running or failing now.
				expect(page.currentAttempt?.id ?? null).toBe(newest(current.filter(({ status }) => status === 'failed' || status === 'deferred'))?.id ?? null);
				expect(page.previewAttempt?.id ?? null).toBe(newest(mine.filter(({ id, status }) => status === 'dry-run-pending' || (status === 'dry-run-failed' && id > (latest?.id ?? 0))))?.id ?? null);
				listed.push(...page.digests.map(({ id, status }) => ({ id, status })));
				cursor = page.historyNext;
				if (cursor !== null) expect(page.digests).toHaveLength(PAGE);
				else expect(page.digests.length).toBeLessThanOrEqual(PAGE);
				query = `?history=${cursor}`;
			} while (cursor !== null);
			expect(listed).toEqual(mine.filter((row) => finished(row) || current.includes(row)).toReversed());
		}),
		{ numRuns: 100 }
	);
});

test('a cursor that is not a digest number shows the first page', async () => {
	await arrange();
	await addDigests(Array.from({ length: PAGE + 5 }, () => ({ status: 'complete' })));
	const first = await read();
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.constantFrom('', '0', '1.5', 'abc', '1e20', '9007199254740992'), fc.integer({ max: 0 }).map(String)), async (cursor) => {
			expect(await read(`?history=${cursor}`)).toEqual(first);
		}),
		{ numRuns: 100 }
	);
});

test('the chosen digest is shown with its own findings, best supported first; any other choice falls back to the newest result', async () => {
	const evidenceArb = fc.array(fc.constantFrom(0, 1), { maxLength: 3 });
	const findingsArb = fc.array(fc.record({ supporterCount: fc.integer({ min: 1, max: 50 }), evidence: evidenceArb }), { maxLength: 4 });
	const digestArb = fc.record({ status: fc.constantFrom(...STATUSES), channelId: fc.constantFrom('UC1', 'UC1', 'UC1', 'UC2'), findings: findingsArb });
	await fc.assert(
		fc.asyncProperty(fc.array(digestArb, { maxLength: 5 }), fc.oneof(fc.nat(4), fc.constantFrom('abc', '99999', '1.5', null)), async (rows, choice) => {
			await arrange();
			const ids = await addDigests(rows);
			const contents = new Map<number, Page['findings']>();
			for (const [index, { findings }] of rows.entries()) {
				const stored: Page['findings'] = [];
				for (const { supporterCount, evidence } of findings) {
					const finding = { category: 'question', summary: `finding of ${ids[index]}`, supporterCount };
					const [{ id }] = await testDb().db.insert(feedbackFindings).values({ digestId: ids[index], ...finding }).returning({ id: feedbackFindings.id });
					const quotes = [];
					for (const [position, hasAbuse] of evidence.entries()) {
						const quote = { sanitizedExcerpt: `excerpt ${position}`, hasAbuse };
						const [row] = await testDb().db.insert(findingEvidence).values({ findingId: id, commentId: 'private-comment', sourceText: 'raw words', ...quote }).returning({ id: findingEvidence.id });
						quotes.push({ id: row.id, ...quote });
					}
					stored.push({ id, ...finding, evidence: quotes });
				}
				contents.set(ids[index], stored);
			}
			const chosen = typeof choice === 'number' ? (ids[choice] ?? null) : null;
			const page = await read(choice === null ? '' : `?digest=${typeof choice === 'number' ? (chosen ?? 88_888) : choice}`);
			const mine = rows.flatMap(({ status, channelId }, index) => (channelId === 'UC1' ? [{ id: ids[index], status }] : []));
			const expected = mine.find((row) => row.id === chosen && finished(row)) ?? newest(mine.filter(({ status }) => status === 'complete')) ?? newest(mine.filter(({ status }) => status === 'dry-run'));
			expect(page.selected?.id ?? null).toBe(expected?.id ?? null);
			const findings = expected ? contents.get(expected.id)! : [];
			const byId = (a: { id: number }, b: { id: number }) => a.id - b.id;
			expect(page.findings.toSorted(byId)).toEqual(findings);
			expect(page.findings.map(({ supporterCount }) => supporterCount)).toEqual(findings.map(({ supporterCount }) => supporterCount).toSorted((a, b) => b - a));
			// The exact words and the comment behind them stay on the server until revealed.
			expect(JSON.stringify(page)).not.toMatch(/raw words|private-comment/);
		}),
		{ numRuns: 100 }
	);
});

test('the page gets the channel’s own state and settings, and none of its secrets', async () => {
	const optional = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: null, freq: 2 });
	const channelArb = fc.record({
		active: fc.constantFrom(0, 1), feedbackEnabled: optional(fc.constantFrom(0, 1)), feedbackCadence: optional(fc.constantFrom('weekly', 'per_100', 'manual')), feedbackThreshold: optional(fc.integer({ min: 2, max: 10 })),
		feedbackCategories: optional(fc.constantFrom('question', 'criticism,request')), feedbackHistoryBoundary: optional(isoTimestampArb), feedbackDryRunUsedAt: optional(isoTimestampArb)
	});
	await fc.assert(
		fc.asyncProperty(channelArb, fc.constantFrom(null, 0, 5), fc.constantFrom('true', 'false', undefined), async (channel, creditsRemaining, dryRun) => {
			await arrange({ ...channel, feedbackHistoryPageToken: 'secret-page-token' }, { creditsRemaining });
			mocks.env.DRY_RUN = dryRun;
			const comment = { id: 'secret-comment', channelId: 'UC1', text: 'secret words', publishedAt: '2026-01-01T00:00:00.000Z' };
			await testDb().db.insert(comments).values({ ...comment, status: 'approved', decidedBy: 'ai' });
			await testDb().db.insert(feedbackHistoryComments).values(comment);
			const page = await read();
			expect(page).toMatchObject({
				ch: { id: 'UC1', title: 'Mine', active: channel.active === 1 },
				history: { active: channel.feedbackHistoryBoundary !== null, boundary: channel.feedbackHistoryBoundary },
				dryRunUsed: channel.feedbackDryRunUsedAt !== null, ingestionPaused: !creditsRemaining, dryRunDeployment: dryRun === 'true', selected: null, findings: [],
				settings: { enabled: channel.feedbackEnabled === 1, cadence: channel.feedbackCadence ?? 'weekly', threshold: channel.feedbackThreshold ?? 3, categories: channel.feedbackCategories?.split(',') ?? ['question', 'criticism', 'correction', 'request'] }
			});
			expect(JSON.stringify(page)).not.toContain('secret');
		}),
		{ numRuns: 100 }
	);
});

test('the page belongs to the team, survives an outage, and fails loudly when the billing state cannot be read', async () => {
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	const query = fc.oneof(fc.constant(''), fc.integer({ min: 1, max: 500 }).map((before) => `?before=${before}`), fc.stringMatching(/^\?[a-z]{1,6}=[a-z0-9]{0,6}$/));
	const elsewhere = fc.stringMatching(/^org-[a-z]{2,8}$/);
	const missing = fc.stringMatching(/^UC-[a-z0-9]{1,8}$/);
	await fc.assert(
		fc.asyncProperty(query, elsewhere, missing, async (asked, orgId, unknown) => {
			await arrange();
			error.mockClear();
			await expect(read(asked, { user: null })).rejects.toMatchObject({ status: 401 });
			await expect(read(asked, undefined, unknown)).rejects.toMatchObject({ status: 404 });
			expect(await read(asked, { user: null, dbDown: true })).toEqual({ ch: { id: 'UC1', title: '' }, maintenance: true });
			await testDb().db.update(channels).set({ orgId }).where(eq(channels.id, 'UC1'));
			await expect(read(asked)).rejects.toMatchObject({ status: 404 });
			expect(error).not.toHaveBeenCalled();
			await arrange({}, null);
			await expect(read(asked)).rejects.toMatchObject({ status: 500, body: { message: expect.stringMatching(/billing state/) } });
			expect(error.mock.calls).toEqual([[expect.any(String), 'org-1', expect.any(Error)]]);
			expectInformativeLogs(error);
		})
	);
});

test('however long the history is, a page reads a bounded number of digests in a fixed number of queries', async () => {
	const cost = async (digests: number) => {
		await arrange();
		await addDigests(Array.from({ length: digests }, () => ({ status: 'complete' })));
		const { client, db } = testDb();
		const execute = vi.spyOn(client, 'execute');
		const { count } = await countDbStatements(db, () => read());
		const sizes = (await Promise.all(execute.mock.results.map(({ value }) => value))).map(({ rows }) => rows.length);
		execute.mockRestore();
		return { count, largest: Math.max(...sizes) };
	};
	const short = await cost(PAGE * 2);
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: PAGE * 2, max: PAGE * 4 }), async (digests) => {
			const long = await cost(digests);
			expect(long).toEqual(short);
			expect(long.largest).toBeLessThanOrEqual(PAGE + 1);
		})
	);
});
