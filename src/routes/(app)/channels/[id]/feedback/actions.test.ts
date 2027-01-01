import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { ENCRYPTION_KEY: 'feedback-actions-test-key', UNLIMITED_ACCESS_EMAILS: '', MODERATY_DEPLOYMENT: 'official-hosted' } as Record<string, string | undefined>,
	real: {} as Pick<typeof import('$lib/server/feedbackDigest'), 'startFeedbackPreview'>,
	startFeedbackPreview: vi.fn(),
	runFeedbackPreview: vi.fn()
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/feedbackDigest', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/server/feedbackDigest')>();
	mocks.real = actual;
	return { ...actual, startFeedbackPreview: mocks.startFeedbackPreview, runFeedbackPreview: mocks.runFeedbackPreview };
});

import { DAY_MS, TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { badMonthsArb, expectWindowStart, isPreset, presetArb, snapshot, submit, type Fields } from '$lib/server/testactions';
import { futureIsoArb, idArb, isoTimestampArb, pastIsoArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { channels, comments, feedbackDigests, feedbackFindings, feedbackHistoryComments, findingEvidence, organizations } from '$lib/server/db/schema';
import { actions } from './+page.server';

const TABLES = ['finding_evidence', 'feedback_findings', 'feedback_digests', 'feedback_history_comments', 'comments', 'channels', 'organizations', 'stripe_subscription_periods', 'memberships', 'users'];
setupTestDb(TABLES);
const NOW = Date.now();
const SECRET = 'private provider response';

let logs: Record<'error' | 'warn', ReturnType<typeof vi.spyOn>>;
beforeEach(() => {
	logs = { error: vi.spyOn(console, 'error').mockImplementation(() => {}), warn: vi.spyOn(console, 'warn').mockImplementation(() => {}) };
});
afterEach(() => {
	expectInformativeLogs(logs.error, logs.warn);
	logs.error.mockRestore();
	logs.warn.mockRestore();
});

const post = (name: keyof typeof actions, fields: Fields, over: Partial<Parameters<typeof submit>[1]> = {}) => submit(actions[name], { id: 'UC1', fields, ...over });
const everything = () => snapshot(TABLES);
const rowOf = async (id: string) => (await testDb().db.select().from(channels).where(eq(channels.id, id)).get())!;

async function arrange({ channel = {}, org = {} }: { channel?: Partial<typeof channels.$inferInsert>; org?: Partial<typeof organizations.$inferInsert> } = {}) {
	await wipeTables(TABLES);
	// Clearing the spies would hide what earlier inputs logged from the check after the test.
	expectInformativeLogs(logs.error, logs.warn);
	logs.error.mockClear();
	logs.warn.mockClear();
	mocks.startFeedbackPreview.mockReset().mockImplementation(mocks.real.startFeedbackPreview);
	mocks.runFeedbackPreview.mockReset().mockResolvedValue({});
	mocks.env.DRY_RUN = 'false';
	await testDb().db.insert(organizations).values([{ id: 'org-1', name: 'One', plan: 'free', creditsRemaining: 100, ...org }, { id: 'org-2', name: 'Two', plan: 'free', creditsRemaining: 100 }]);
	const row = { userId: 'user-1', orgId: 'org-1', refreshTokenEnc: 'enc', feedbackEnabled: 1 };
	await testDb().db.insert(channels).values([{ ...row, id: 'UC1', title: 'Mine', ...channel }]);
	await testDb().db.insert(channels).values([{ ...row, id: 'UC2', title: 'Neighbour' }]);
}
/** Only UC1's row may differ from the snapshot, and only in the given columns. */
async function expectOnlyChannelChange(before: Awaited<ReturnType<typeof everything>>, row: typeof channels.$inferSelect, changes: Partial<typeof channels.$inferSelect>) {
	expect(await rowOf('UC1')).toEqual({ ...row, ...changes });
	const others = (state: typeof before) => ({ ...state, channels: state.channels.filter(({ id }) => id !== 'UC1') });
	expect(others(await everything())).toEqual(others(before));
}

const SETTINGS = { enabled: 'on', cadence: 'weekly', category: 'question', threshold: '3' };

test('everything that spends credits is for the owner, and nobody reaches another team’s channel', async () => {
	const fields: Record<keyof typeof actions, Fields> = { settings: SETTINGS, analyzeHistory: { months: '3' }, dryRun: { months: '3' }, generate: {}, reveal: { evidenceId: '1' } };
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...(Object.keys(fields) as (keyof typeof actions)[])), fc.constantFrom('signed out', 'member', 'admin', 'foreign', 'missing'), async (name, caller) => {
			await arrange(caller === 'foreign' ? { channel: { orgId: 'org-2' } } : {});
			const before = await everything();
			const user = caller === 'signed out' ? null : { ...TEST_OWNER, orgRole: caller === 'member' || caller === 'admin' ? caller : ('owner' as const) };
			const reply = post(name, fields[name], { user, ...(caller === 'missing' ? { id: 'UC-missing' } : {}) });
			// Any member may read the evidence; here none is stored.
			if (name === 'reveal' && (caller === 'member' || caller === 'admin')) expect(await reply).toMatchObject({ status: 404, data: { scope: 'reveal' } });
			else await expect(reply).rejects.toMatchObject({ status: caller === 'signed out' ? 401 : caller === 'member' || caller === 'admin' ? 403 : 404 });
			expect(await everything()).toEqual(before);
			expect(mocks.startFeedbackPreview).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

test('settings are stored as chosen, with the categories in one fixed order, and a form with any invalid field changes nothing', async () => {
	const CATEGORIES = ['question', 'criticism', 'correction', 'request'];
	const formArb = fc.record({
		enabled: fc.constantFrom('on', null),
		cadence: fc.constantFrom('weekly', 'per_100', 'manual', 'weekly', 'per_100', 'manual', 'daily', '', null),
		category: fc.oneof({ weight: 6, arbitrary: fc.shuffledSubarray(CATEGORIES, { minLength: 1 }) }, fc.constantFrom<string[]>([], ['question', 'hate'], ['Question'])),
		threshold: fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 2, max: 10 }).map(String) }, fc.constantFrom('1', '11', '2.5', 'x', '', null))
	});
	await fc.assert(
		fc.asyncProperty(formArb, fc.constantFrom(0, 1, null), async (form, feedbackEnabled) => {
			await arrange({ channel: { feedbackEnabled } });
			const [before, row] = [await everything(), await rowOf('UC1')];
			const reply = await post('settings', form);
			const threshold = Number(form.threshold);
			const wrong = !['weekly', 'per_100', 'manual'].includes(form.cadence ?? '') ? /Cadence/
				: form.category.some((category) => !CATEGORIES.includes(category)) ? /Unknown/
				: form.category.length === 0 ? /at least one/
				: Number.isInteger(threshold) && threshold >= 2 && threshold <= 10 ? null : /2 to 10/;
			if (wrong) {
				expect(reply).toEqual({ status: 400, data: { scope: 'settings', error: expect.stringMatching(wrong) } });
				expect(await everything()).toEqual(before);
			} else {
				expect(reply).toMatchObject({ ok: true, scope: 'settings' });
				await expectOnlyChannelChange(before, row, {
					feedbackEnabled: form.enabled ? 1 : 0, feedbackCadence: form.cadence, feedbackThreshold: threshold,
					feedbackCategories: CATEGORIES.filter((category) => form.category.includes(category)).join(',')
				});
			}
		}),
		{ numRuns: 150 }
	);
});

const envArb = fc.constantFrom('false', 'false', 'false', 'false', 'true', 'ture', undefined);

test('a history scan is queued from the chosen window only when it can run, is paid for and none is running', async () => {
	const payerArb = fc.constantFrom({ org: { creditsRemaining: 1 }, denied: null }, { org: {}, denied: null }, { org: { creditsRemaining: null }, denied: 'purchase' }, { org: { plan: 'lifetime' }, denied: 'key' }, { org: { plan: 'lifetime', openaiKeyEnc: 'not-ciphertext' }, denied: 'unknown' });
	const stateArb = fc.record({ active: fc.constantFrom(1, 1, 1, 0), feedbackEnabled: fc.constantFrom(1, 1, 1, 0, null), feedbackHistoryBoundary: fc.option(isoTimestampArb, { nil: null, freq: 2 }), feedbackHistoryPageToken: fc.option(idArb, { nil: null }), feedbackHistoryScanId: fc.option(idArb, { nil: null }), cursor: isoTimestampArb, nextPageToken: idArb });
	await fc.assert(
		fc.asyncProperty(
			fc.record({ state: stateArb, dryRun: envArb, months: fc.oneof({ weight: 4, arbitrary: presetArb.map(String) }, badMonthsArb, fc.constantFrom('all', null)), payer: payerArb, busyUntil: fc.option(futureIsoArb(NOW + 60_000), { nil: null, freq: 2 }), lease: fc.option(pastIsoArb(NOW), { nil: null }) }),
			async ({ state, dryRun, months, payer, busyUntil, lease }) => {
				await arrange({ channel: { ...state, leaseExpiresAt: busyUntil ?? lease }, org: payer.org });
				mocks.env.DRY_RUN = dryRun;
				const [before, row] = [await everything(), await rowOf('UC1')];
				const from = Date.now();
				const request = post('analyzeHistory', { months });
				const refused = async (status: number, error: RegExp, extra = {}) => {
					expect(await request).toEqual({ status, data: { scope: 'history', error: expect.stringMatching(error), ...extra } });
					expect(await everything()).toEqual(before);
				};
				// Without a choice the page's default of three months applies.
				if (!isPreset(months ?? '3')) return refused(400, /1, 3, 6, 12, or 24/);
				if (dryRun !== 'true' && dryRun !== 'false') {
					await expect(request).rejects.toMatchObject({ status: 500, body: { message: expect.stringContaining('DRY_RUN') } });
					expect(await everything()).toEqual(before);
				} else {
					if (dryRun === 'true') return refused(409, /dry-run mode/);
					if (!state.active || !state.feedbackEnabled) return refused(409, /Resume the channel and enable/);
					if (payer.denied === 'unknown') {
						await refused(503, /Could not verify/);
						expect(logs.error).toHaveBeenCalledWith(expect.any(String), 'UC1', expect.any(Error));
					} else {
						if (payer.denied) {
							await refused(402, payer.denied === 'key' ? /requires your own OpenAI API key/ : /purchase credits/, { historyAccess: payer.denied });
							expect(logs.warn.mock.calls).toEqual([[expect.any(String), { channelId: 'UC1', orgId: 'org-1', reason: payer.denied }]]);
						} else {
							// Restarting a running scan would charge its comments again.
							if (state.feedbackHistoryBoundary || busyUntil) return refused(409, /already running|busy/);

							expect(await request).toEqual({ ok: true, scope: 'history', message: expect.stringMatching(/started/) });
							const { feedbackHistoryBoundary, feedbackHistoryScanId } = await rowOf('UC1');
							expectWindowStart(feedbackHistoryBoundary!, Number(months ?? '3'), from, Date.now());
							await expectOnlyChannelChange(before, row, { feedbackHistoryBoundary, feedbackHistoryPageToken: null, feedbackHistoryScanId });
							expect(feedbackHistoryScanId).toMatch(/\w/);
							// The id scopes what the scan is charged for, so each scan gets its own.
							expect(feedbackHistoryScanId).not.toBe(state.feedbackHistoryScanId);
						}
					}
				}
			}
		),
		{ numRuns: 250 }
	);
});

const REFUSED = { busy: { leaseExpiresAt: new Date(NOW + DAY_MS).toISOString() }, paused: { active: 0 }, used: { feedbackDryRunUsedAt: new Date(NOW - DAY_MS).toISOString() } };

test('a preview starts once on a usable channel and answers before it finishes, and a refused one changes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				months: fc.oneof({ weight: 4, arbitrary: presetArb.map(String) }, badMonthsArb, fc.constantFrom('all', null)), dryRun: fc.constantFrom('false', 'true', 'false', 'true', 'ture', undefined),
				funded: fc.boolean(), freeRunSpent: fc.constantFrom(false, false, false, true), refusal: fc.constantFrom(null, null, null, null, 'busy', 'paused', 'used'), outcome: fc.constantFrom('finishes', 'finishes', 'dies', 'cannot start'), leaseLost: fc.boolean()
			}),
			async ({ months, dryRun, funded, freeRunSpent, refusal, outcome, leaseLost }) => {
				await arrange({ org: { creditsRemaining: funded ? 5 : null, freeDryRunUsedAt: freeRunSpent ? new Date(NOW - DAY_MS).toISOString() : null }, channel: refusal ? REFUSED[refusal] : {} });
				mocks.env.DRY_RUN = dryRun;
				const runner = Promise.withResolvers<object>();
				mocks.runFeedbackPreview.mockReturnValue(runner.promise);
				if (outcome === 'cannot start') mocks.startFeedbackPreview.mockRejectedValueOnce(new Error(SECRET));
				const [before, row] = [await everything(), await rowOf('UC1')];
				const from = Date.now();
				const request = post('dryRun', { months });
				const window = months ?? '3';
				const refused = async (status: number, error: RegExp) => {
					expect(await request).toEqual({ status, data: { scope: 'feedbackDryRun', error: expect.stringMatching(error) } });
				};
				const spent = !funded && freeRunSpent && refusal !== 'used';
				const runs = (window === 'all' || isPreset(window)) && (dryRun === 'true' || dryRun === 'false') && !refusal && !spent;
				if (!runs) {
					if (window !== 'all' && !isPreset(window)) await refused(400, /1, 3, 6, 12, 24.*all time/);
					else if (dryRun !== 'true' && dryRun !== 'false') await expect(request).rejects.toMatchObject({ status: 500, body: { message: expect.stringContaining('DRY_RUN') } });
					else if (refusal === 'paused') await refused(409, /Resume/);
					else if (spent) await refused(402, /one free dry run/);
					else await refused(409, refusal === 'used' ? /one free feedback|1 free feedback/ : /busy/);
					expect(await everything()).toEqual(before);
					expect(mocks.runFeedbackPreview).not.toHaveBeenCalled();
				} else {
					const reply = await request;
					const to = Date.now();
					const [[channelId, { boundary, claim }]] = mocks.startFeedbackPreview.mock.calls;
					expect([channelId, claim]).toEqual(['UC1', { orgId: 'org-1', refreshTokenEnc: 'enc', leaseExpiresAt: expect.any(String) }]);
					expectWindowStart(boundary, window === 'all' ? 'all' : Number(window), from, to);
					const digests = await testDb().db.select().from(feedbackDigests).all();
					const claimed = { ...row, feedbackDryRunUsedAt: expect.any(String) };
					if (outcome === 'cannot start') {
						expect(reply).toEqual({ status: 500, data: { scope: 'feedbackDryRun', attempted: true, error: expect.stringMatching(/used your one free/) } });
						expect(JSON.stringify(reply)).not.toContain(SECRET);
						expect(logs.error.mock.calls).toEqual([[expect.any(String), 'UC1', expect.objectContaining({ message: SECRET })]]);
						expect(await rowOf('UC1')).toEqual({ ...claimed, leaseExpiresAt: null });
						expect(digests).toEqual([]);
						expect(mocks.runFeedbackPreview).not.toHaveBeenCalled();
					} else {
						expect(reply).toEqual({ ok: true, scope: 'feedbackDryRun', dryRunUsed: true, message: expect.stringMatching(/started/) });
						expect(digests).toEqual([expect.objectContaining({ channelId: 'UC1', status: 'dry-run-pending', windowStart: boundary, creditsUsed: null })]);
						// Still running: the channel stays claimed for as long as it may take.
						expect(await rowOf('UC1')).toEqual({ ...claimed, leaseExpiresAt: claim.leaseExpiresAt });
						expect(mocks.runFeedbackPreview.mock.calls).toEqual([['UC1', digests[0].id, { boundary, deadline: expect.any(Number), claim }]]);
						const { deadline } = mocks.runFeedbackPreview.mock.calls[0][2];
						expect(deadline).toBeGreaterThan(to);
						expect(Date.parse(claim.leaseExpiresAt)).toBeGreaterThan(deadline);
						const stolen = new Date(NOW + 2 * DAY_MS).toISOString();
						if (leaseLost) await testDb().db.update(channels).set({ leaseExpiresAt: stolen }).where(eq(channels.id, 'UC1'));
						if (outcome === 'dies') runner.reject(new Error(SECRET));
						else runner.resolve({});
						// The release follows the runner; a claim somebody else took meanwhile is not released.
						if (leaseLost) await new Promise((resolve) => setTimeout(resolve, 5));
						await vi.waitFor(async () => expect(await rowOf('UC1')).toEqual({ ...claimed, leaseExpiresAt: leaseLost ? stolen : null }), { interval: 2 });
						expect(logs.error.mock.calls).toEqual(outcome === 'dies' ? [[expect.any(String), 'UC1', expect.objectContaining({ message: SECRET })]] : []);
					}
					await testDb().db.update(channels).set({ leaseExpiresAt: null }).where(eq(channels.id, 'UC1'));
					expect(await post('dryRun', { months: '3' })).toMatchObject({ status: 409, data: { error: expect.stringMatching(/already used/) } });
					if (!funded) expect(await post('dryRun', { months: '3' }, { id: 'UC2' })).toMatchObject({ status: 402 });
					expect(mocks.startFeedbackPreview).toHaveBeenCalledTimes(1);
				}
			}
		),
		{ numRuns: 200 }
	);
});

test('a preview that cannot be claimed, or whose claim cannot be released, is reported without its cause', async () => {
	await fc.assert(
		fc.asyncProperty(presetArb.map(String), async (months) => {
			await arrange();
			const update = testDb().db.update.bind(testDb().db);
			const broken = vi.spyOn(testDb().db, 'update').mockImplementation(() => {
				throw new Error(SECRET);
			});
			const reply = await post('dryRun', { months });
			expect(reply).toEqual({ status: 500, data: { scope: 'feedbackDryRun', error: expect.stringMatching(/could not be started/) } });
			expect(JSON.stringify(reply)).not.toContain(SECRET);
			expect(logs.error.mock.calls).toEqual([[expect.any(String), 'UC1', expect.objectContaining({ message: SECRET })]]);
			expect(mocks.startFeedbackPreview).not.toHaveBeenCalled();

			broken.mockImplementation(((table: typeof channels) => ({
				set: (values: Partial<typeof channels.$inferInsert>) => {
					if (values.leaseExpiresAt === null) throw new Error(SECRET);
					return update(table).set(values);
				}
			})) as unknown as typeof update);
			logs.error.mockClear();
			expect(await post('dryRun', { months })).toMatchObject({ ok: true });
			await vi.waitFor(() => expect(logs.error.mock.calls).toEqual([[expect.any(String), 'UC1', expect.objectContaining({ message: SECRET })]]));
			broken.mockRestore();
		})
	);
});

test('evidence shows the words its digest read, asks first when they are abusive, and says nothing about who wrote them', async () => {
	const textArb = fc.option(fc.string({ minLength: 1, maxLength: 40 }), { nil: null, freq: 2 });
	await fc.assert(
		fc.asyncProperty(
			fc.record({ pinned: textArb, snapshotText: textArb, live: textArb, hasAbuse: fc.constantFrom(0, 1), confirmedAbuse: fc.constantFrom('yes', 'yes', 'no', null), digest: fc.constantFrom('own', 'own', 'own', 'other channel'), storesOf: fc.constantFrom('UC1', 'UC1', 'UC2'), role: fc.constantFrom('member', 'admin', 'owner') }),
			fc.oneof({ weight: 6, arbitrary: fc.constant(null) }, fc.constantFrom('1.5', '0', '-1', '9007199254740992', 'x', '')),
			async ({ pinned, snapshotText, live, hasAbuse, confirmedAbuse, digest, storesOf, role }, badId) => {
				await arrange();
				const stored = { id: 'c1', channelId: storesOf, publishedAt: '2026-01-01T00:00:00.000Z' };
				if (snapshotText !== null) await testDb().db.insert(feedbackHistoryComments).values({ ...stored, text: snapshotText });
				if (live !== null) await testDb().db.insert(comments).values({ ...stored, text: live, authorName: 'Author Secret', authorChannelId: 'author-secret', status: 'approved', decidedBy: 'ai' });
				const [{ digestId }] = await testDb().db.insert(feedbackDigests).values({ channelId: digest === 'own' ? 'UC1' : 'UC2', windowStart: '1970-01-01', windowEnd: '2026-01-01', status: 'complete' }).returning({ digestId: feedbackDigests.id });
				const [{ findingId }] = await testDb().db.insert(feedbackFindings).values({ digestId, category: 'criticism', summary: 'audio', supporterCount: 2 }).returning({ findingId: feedbackFindings.id });
				const [{ evidenceId }] = await testDb().db.insert(findingEvidence).values({ findingId, commentId: 'c1', sanitizedExcerpt: 'audio', hasAbuse, sourceText: pinned }).returning({ evidenceId: findingEvidence.id });
				const reply = await post('reveal', { evidenceId: badId ?? String(evidenceId), confirmedAbuse }, { user: { ...TEST_OWNER, orgRole: role } });
				if (badId !== null) {
					expect(reply).toEqual({ status: 400, data: { scope: 'reveal', error: expect.stringMatching(/Invalid/) } });
				} else {
					// An edit or a rescan after the digest must not change what it is shown to have read.
					const text = pinned ?? (storesOf === 'UC1' ? (snapshotText ?? live) : null);
					if (digest !== 'own' || text === null) {
						expect(reply).toEqual({ status: 404, data: { scope: 'reveal', evidenceId, error: expect.stringMatching(/no longer available/) } });
						expect(logs.error.mock.calls).toEqual([[expect.any(String), { channelId: 'UC1', evidenceId, userId: 'user-1' }]]);
					} else expect(reply).toEqual({ scope: 'reveal', evidenceId, ...(hasAbuse && confirmedAbuse !== 'yes' ? { confirmationRequired: true } : { text }) });
				}
			}
		),
		{ numRuns: 200 }
	);
});
