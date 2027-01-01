// Properties of one runChannel call against the real in-memory database. Only the
// network seams are faked: YouTube, the AI scorers, BYOK key lookup and token
// decryption. Idempotent ingest, forced-preview durability, page limits and the
// human queue on scoring failures are in pipeline*.pbt.test.ts; the billing gate
// and claimed previews are in run.unpaid.test.ts and run.preview-cap.test.ts.

import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = await vi.hoisted(async () => (await import('../pbt-support')).createPipelineMocks());
const BAD_SCORE = vi.hoisted(() => 0.77);

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/crypto', () => ({ decrypt: mocks.decrypt }));
vi.mock('$lib/server/moderation', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/server/moderation')>();
	return {
		...actual,
		scoreComment: mocks.scoreComment,
		serializeScores: (scores: Parameters<typeof actual.serializeScores>[0]) => {
			if (scores.harassment === BAD_SCORE) throw new Error('scores cannot be stored');
			return actual.serializeScores(scores);
		}
	};
});
vi.mock('$lib/server/tone', () => ({ scoreTone: mocks.scoreTone }));
vi.mock('$lib/server/openaiKey', () => ({ resolveOpenAiKey: mocks.resolveOpenAiKey }));
vi.mock('$lib/server/youtube', async () => (await import('../pbt-support')).youtubeMockModule(mocks));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channels, comments, creditTransactions, moderationActions, organizations, rules } from '$lib/server/db/schema';
import { runFailureAction } from '$lib/runHealth';
import { DeadlineExceededError } from '$lib/server/http';
import { scoresFor } from '$lib/server/pbt-support';
import '$lib/server/testarbitraries';
import { expectInformativeLogs, loggedFields } from '$lib/server/testlogs';
import type { CommentPage, NewComment } from '$lib/server/youtube';

import { runChannel } from './run';

const TABLES = ['moderation_actions', 'comments', 'audit_log', 'rules', 'channel_allowed_handles', 'channels', 'organizations', 'credit_transactions', 'stripe_subscription_periods'];
const CHANNEL = 'UC1';
const ORG = 'org-1';

setupTestDb(TABLES);

/** Fresh database and fakes for one generated case. Returns the console spies. */
async function fresh() {
	vi.restoreAllMocks();
	vi.resetAllMocks();
	await wipeTables(TABLES);
	mocks.env.DRY_RUN = 'false';
	mocks.env.MODERATY_DEPLOYMENT = 'official-hosted';
	scoreBy(() => 0.1);
	return {
		info: vi.spyOn(console, 'info').mockImplementation(() => {}),
		warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
		error: vi.spyOn(console, 'error').mockImplementation(() => {})
	};
}

function scoreBy(score: (text: string) => number) {
	mocks.scoreComment.mockImplementation(async (text: string) => ({ score: score(text), scores: scoresFor(score(text)) }));
}

async function seedChannel(values: Partial<typeof channels.$inferInsert> = {}, org: Partial<typeof organizations.$inferInsert> | null = {}) {
	if (org) await testDb().db.insert(organizations).values({ id: ORG, name: 'Org', creditsRemaining: 1000, ...org });
	await testDb().db.insert(channels).values({ id: CHANNEL, userId: org ? 'owner-1' : null, orgId: org ? ORG : null, title: 'Channel', refreshTokenEnc: 'grant', ...values });
}

async function seedRule(action: 'hold' | 'delete') {
	await testDb().db.insert(rules).values({ channelId: CHANNEL, type: 'keyword', pattern: 'spam', action });
}

async function seedStored(ids: string[], values: Partial<typeof comments.$inferInsert> = {}) {
	if (ids.length) await testDb().db.insert(comments).values(ids.map((id) => ({ id, channelId: CHANNEL, text: 'stored', publishedAt: stamp(0), status: 'approved', decidedBy: 'ai', ...values })));
}

function comment(index: number, values: Partial<NewComment> = {}): NewComment {
	const id = `c${index}`;
	return { id, threadId: id, videoId: 'video-1', authorChannelId: `author-${index}`, authorName: `Author ${index}`, text: `words ${index}`, publishedAt: stamp(index), ...values };
}

function listing(page: NewComment[], nextPageToken: string | null = null, reachedCursor = true): CommentPage {
	return { comments: page, nextPageToken, reachedCursor };
}

function serve(page: CommentPage) {
	mocks.fetchNewComments.mockResolvedValue(page);
}

/** A timestamp `minute` minutes into 2026, written with a UTC offset of `offset` minutes. */
function stamp(minute: number, offset = 0): string {
	const local = new Date(Date.UTC(2026, 0, 1, 0, minute + offset)).toISOString().slice(0, 19);
	if (offset === 0) return `${local}.000Z`;
	const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
	const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
	return `${local}${offset < 0 ? '-' : '+'}${hours}:${minutes}`;
}

// Few distinct minutes, so two comments often share one instant.
const instantArb = fc.tuple(fc.integer({ min: 0, max: 6 }), fc.constantFrom(0, 330, -480, 840)).map(([minute, offset]) => stamp(minute, offset));
const tokenArb = fc.stringMatching(/^[a-z0-9]{1,8}$/);
const listingArb = fc.record({ nextPageToken: fc.option(tokenArb), reachedCursor: fc.boolean() });
const historyArb = fc.record({ historyBoundary: fc.option(instantArb), historyScanId: fc.option(tokenArb) });

async function channelNow() {
	return (await testDb().db.select().from(channels).where(eq(channels.id, CHANNEL)).get())!;
}

async function written() {
	const db = testDb().db;
	return {
		comments: await db.select().from(comments).all(),
		actions: await db.select().from(moderationActions).all(),
		audit: await db.select().from(auditLog).all(),
		charges: await db.select().from(creditTransactions).all()
	};
}

async function balance() {
	return (await testDb().db.select({ left: organizations.creditsRemaining }).from(organizations).where(eq(organizations.id, ORG)).get())!.left;
}

const sorted = (values: string[]) => [...values].sort();

test('a live run fetches from the stored position and moves the checkpoint past a listing only once it is finished', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				cursor: fc.option(instantArb),
				nextPageToken: fc.option(tokenArb),
				scanCursor: fc.option(instantArb),
				maxPages: fc.integer({ min: 1, max: 10 }),
				deadlineAhead: fc.option(fc.integer({ min: 60_000, max: 3_600_000 }), { nil: undefined }),
				page: fc.array(fc.record({ publishedAt: instantArb, stored: fc.boolean() }), { maxLength: 6 }),
				next: listingArb,
				handlesFail: fc.boolean()
			}),
			async (world) => {
				const { info } = await fresh();
				const page = world.page.map(({ publishedAt }, index) => comment(index, { publishedAt }));
				const stored = page.filter((_, index) => world.page[index].stored).map(({ id }) => id);
				await seedChannel({ cursor: world.cursor, nextPageToken: world.nextPageToken, scanCursor: world.scanCursor });
				await seedStored(stored);
				serve(listing(page, world.next.nextPageToken, world.next.reachedCursor));
				if (world.handlesFail) mocks.fetchAuthorHandles.mockRejectedValue(new Error('lookup down'));
				const deadline = world.deadlineAhead === undefined ? undefined : Date.now() + world.deadlineAhead;

				const result = await runChannel(CHANNEL, { maxPages: world.maxPages, deadline });

				const fresh_ = page.length - stored.length;
				expect(result).toEqual({ fetched: page.length, acted: 0, queued: 0, partial: false, skipped: false, dryRun: false, ...(world.handlesFail ? { handleLookupError: true } : {}) });
				expect(mocks.fetchNewComments.mock.calls).toEqual([[CHANNEL, 'access-token', world.cursor, { maxPages: world.maxPages, pageToken: world.nextPageToken, deadline }]]);
				expect(mocks.scoreComment).toHaveBeenCalledTimes(fresh_);
				expect((await written()).comments).toHaveLength(page.length);
				// Stable sort: of two comments at one instant, the first listed one wins.
				const newest = page.map(({ publishedAt }) => publishedAt).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? world.cursor;
				const scan = world.scanCursor ?? newest;
				const complete = world.next.reachedCursor || world.next.nextPageToken === null;
				expect(await channelNow()).toMatchObject(
					complete ? { cursor: scan, nextPageToken: null, scanCursor: null } : { cursor: world.cursor, nextPageToken: world.next.nextPageToken, scanCursor: scan }
				);
				expect(info).toHaveBeenCalledWith(expect.stringContaining(`fetched=${page.length} skippedAlreadySeen=${stored.length} staged=${fresh_} deferred=0 acted=0 queued=0 rescan=false`));
				expect(info).toHaveBeenCalledWith(expect.stringContaining(complete ? `complete — cursor now ${scan}` : `continues next run (boundary ${world.cursor})`));
			}
		)
	);
});

test('a run that started before a new history request cannot overwrite that request', async () => {
	await fc.assert(
		fc.asyncProperty(historyArb, historyArb, tokenArb, fc.integer({ min: 0, max: 3 }), listingArb, async (before, drawn, fresher, size, next) => {
			// A new request differs from the old one in its boundary or its scan id.
			const same = before.historyBoundary === drawn.historyBoundary && before.historyScanId === drawn.historyScanId;
			const after = same ? { ...drawn, historyScanId: `${before.historyScanId ?? ''}${fresher}` } : drawn;
			await fresh();
			await seedChannel(before);
			mocks.fetchNewComments.mockImplementation(async () => {
				await testDb().db.update(channels).set(after).where(eq(channels.id, CHANNEL));
				return listing(Array.from({ length: size }, (_, index) => comment(index)), next.nextPageToken, next.reachedCursor);
			});

			await expect(runChannel(CHANNEL)).rejects.toThrow(`history checkpoint changed for channel ${CHANNEL}`);

			expect(await channelNow()).toMatchObject({ ...after, cursor: null, nextPageToken: null, scanCursor: null });
		})
	);
});

const dryArb = fc.constantFrom(
	{ env: 'true', forceDryRun: undefined },
	{ env: 'true', forceDryRun: false },
	{ env: 'true', forceDryRun: true },
	{ env: 'false', forceDryRun: true }
);

test('a dry run decides every listed comment it should, writes only audit rows and leaves YouTube, credits and the checkpoint alone', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				dry: dryArb,
				window: fc.option(fc.record({ boundary: instantArb, pageToken: fc.option(tokenArb) }), { nil: undefined }),
				history: fc.option(instantArb),
				cursor: fc.option(instantArb),
				page: fc.array(fc.record({ spam: fc.boolean(), stored: fc.boolean(), padding: fc.integer({ min: 0, max: 700 }) }), { maxLength: 6 }),
				next: listingArb,
				credits: fc.integer({ min: 1, max: 3 }),
				handlesFail: fc.boolean()
			}),
			async (world) => {
				const { info } = await fresh();
				mocks.env.DRY_RUN = world.dry.env;
				const page = world.page.map(({ spam, padding }, index) => comment(index, { text: `${spam ? 'spam ' : ''}words ${index} ${'x'.repeat(padding)}` }));
				const stored = page.filter((_, index) => world.page[index].stored).map(({ id }) => id);
				await seedChannel({ cursor: world.cursor, historyBoundary: world.history }, { creditsRemaining: world.credits });
				await seedRule('delete');
				await seedStored(stored);
				serve(listing(page, world.next.nextPageToken, world.next.reachedCursor));
				if (world.handlesFail) mocks.fetchAuthorHandles.mockRejectedValue(new Error('lookup down'));
				const before = { channel: await channelNow(), comments: (await written()).comments };

				const result = await runChannel(CHANNEL, { forceDryRun: world.dry.forceDryRun, window: world.window });

				// A window preview or a history rescan looks at stored comments again.
				const rescore = world.window !== undefined || world.history !== null;
				const audited = page.filter(({ id }) => rescore || !stored.includes(id));
				const matched = audited.filter(({ text }) => text.startsWith('spam')).length;
				expect(result).toEqual({
					fetched: page.length, acted: matched, queued: 0, partial: false, skipped: false, dryRun: true,
					...(world.handlesFail ? { handleLookupError: true } : {}),
					...(world.window ? { windowComplete: world.next.reachedCursor || world.next.nextPageToken === null, windowNextPageToken: world.next.reachedCursor ? null : world.next.nextPageToken } : {})
				});
				expect(mocks.fetchNewComments.mock.calls).toEqual([[
					CHANNEL, 'access-token',
					world.window ? world.window.boundary : world.cursor,
					{ maxPages: world.window ? 1 : 3, pageToken: world.window ? world.window.pageToken : null, deadline: undefined }
				]]);
				expect(mocks.scoreComment).toHaveBeenCalledTimes(audited.length - matched);
				expect(loggedFields(info)).toMatchObject({ fetched: String(page.length), skippedAlreadySeen: String(page.length - audited.length), rescan: String(world.history !== null), audited: String(matched) });
				const after = await written();
				expect(sorted(after.audit.map(({ commentId }) => commentId))).toEqual(sorted(audited.map(({ id }) => id)));
				for (const row of after.audit) {
					expect(row.action).toBe('dry-run');
					expect(row.text).toBe(page.find(({ id }) => id === row.commentId)!.text.slice(0, 500));
					expect(row.reason!.includes(runFailureAction('handles'))).toBe(world.handlesFail);
				}
				expect(after.comments).toEqual(before.comments);
				expect(after.actions).toEqual([]);
				expect(after.charges).toEqual([]);
				expect(await balance()).toBe(world.credits);
				expect(await channelNow()).toEqual(before.channel);
				expect(mocks.deleteComment).not.toHaveBeenCalled();
				expect(mocks.setModerationStatus).not.toHaveBeenCalled();
			}
		)
	);
});

const obstacleArb = fc.oneof(
	fc.constant({ kind: 'none' as const }),
	fc.record({ kind: fc.constant('bad-env' as const), value: fc.option(fc.string().filter((value) => value !== 'true' && value !== 'false'), { nil: undefined }) }),
	fc.record({ kind: fc.constant('live-window' as const), boundary: instantArb, pageToken: fc.option(tokenArb) }),
	fc.record({ kind: fc.constant('missing' as const), id: tokenArb }),
	fc.constant({ kind: 'inactive' as const })
);

test('a run that may not start asks YouTube nothing and writes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(obstacleArb, fc.integer({ min: 0, max: 3 }), async (obstacle, size) => {
			const { info } = await fresh();
			await seedChannel(obstacle.kind === 'inactive' ? { active: 0 } : {});
			serve(listing(Array.from({ length: size }, (_, index) => comment(index))));
			if (obstacle.kind === 'bad-env') mocks.env.DRY_RUN = obstacle.value;
			const before = await channelNow();
			const run = runChannel(obstacle.kind === 'missing' ? obstacle.id : CHANNEL, obstacle.kind === 'live-window' ? { window: obstacle } : {});

			if (obstacle.kind === 'none') {
				await expect(run).resolves.toMatchObject({ fetched: size, skipped: false });
				expect(mocks.fetchNewComments).toHaveBeenCalledTimes(1);
			} else {
				if (obstacle.kind === 'inactive') {
					await expect(run).resolves.toEqual({ fetched: 0, acted: 0, queued: 0, partial: false, skipped: true, dryRun: false });
					expect(info).toHaveBeenCalledWith(`run ${CHANNEL}: skipped — channel inactive`);
				} else {
					await expect(run).rejects.toThrow(
						{ 'bad-env': 'DRY_RUN must be true or false', 'live-window': 'window mode requires dry-run', missing: 'channel not found' }[obstacle.kind]
					);
				}
				expect(mocks.refreshAccessToken).not.toHaveBeenCalled();
				expect(mocks.fetchNewComments).not.toHaveBeenCalled();
				expect(await written()).toEqual({ comments: [], actions: [], audit: [], charges: [] });
				expect(await channelNow()).toEqual(before);
			}
		})
	);
});

const PHASES = ['fetch', 'video', 'score', 'tone', 'deactivated while scoring', 'deleted while scoring', 'deactivated after staging', 'write'] as const;

test('a deadline or a deleted account stops the run where it is, with nothing past that point done', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...PHASES), fc.integer({ min: 1, max: 4 }), async (phase, size) => {
			const { info, warn, error } = await fresh();
			const staged = phase === 'deactivated after staging' || phase === 'write';
			await seedChannel({ toneLevel: phase === 'video' || phase === 'tone' ? 2 : 0 });
			await seedRule('delete');
			serve(listing(Array.from({ length: size }, (_, index) => comment(index, staged ? { text: `spam ${index}` } : {}))));
			const late = new DeadlineExceededError();
			const deactivate = () => testDb().db.update(channels).set({ active: 0 }).where(eq(channels.id, CHANNEL));
			mocks.scoreTone.mockResolvedValue({ score: 0 });
			if (phase === 'fetch') mocks.fetchNewComments.mockRejectedValue(late);
			if (phase === 'video') mocks.fetchVideoMetadata.mockRejectedValue(late);
			if (phase === 'score') mocks.scoreComment.mockRejectedValue(late);
			if (phase === 'tone') mocks.scoreTone.mockRejectedValue(late);
			if (phase === 'write') mocks.deleteComment.mockRejectedValue(late);
			if (phase === 'deactivated while scoring' || phase === 'deleted while scoring') {
				mocks.scoreComment.mockImplementation(async () => {
					if (phase === 'deleted while scoring') await testDb().db.delete(channels).where(eq(channels.id, CHANNEL));
					else await deactivate();
					return { score: 0.1, scores: scoresFor(0.1) };
				});
			}
			if (phase === 'deactivated after staging') {
				const transaction = testDb().db.transaction.bind(testDb().db);
				vi.spyOn(testDb().db, 'transaction').mockImplementationOnce(async (work) => {
					const result = await transaction(work);
					await deactivate();
					return result;
				});
			}

			const result = await runChannel(CHANNEL);

			const deadline = ['fetch', 'video', 'score', 'tone', 'write'].includes(phase);
			expect(result).toMatchObject({ partial: true, skipped: false, fetched: phase === 'fetch' ? 0 : size, stoppedReason: deadline ? 'deadline' : 'deactivated' });
			expect((deadline ? warn : info).mock.calls.join()).toContain(CHANNEL);
			expectInformativeLogs(info, warn, error);
			const after = await written();
			expect(after.comments).toHaveLength(staged ? size : 0);
			if (!staged) expect(after.audit).toEqual([]);
			if (phase !== 'write') expect(mocks.deleteComment).not.toHaveBeenCalled();
			if (phase !== 'deleted while scoring') expect(await channelNow()).toMatchObject({ cursor: null, nextPageToken: null });
		})
	);
});

test('a comment that cannot be decided fails the run by name, after the others are staged and before the checkpoint moves', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }).filter((bad) => bad.includes(true)), async (bad) => {
			await fresh();
			await seedChannel();
			serve(listing(bad.map((broken, index) => comment(index, { text: `${broken ? 'broken' : 'fine'} ${index}` }))));
			scoreBy((text) => (text.startsWith('broken') ? BAD_SCORE : 0.1));
			const ids = (wanted: boolean) => bad.flatMap((broken, index) => (broken === wanted ? [`c${index}`] : []));

			const failure = await runChannel(CHANNEL).then(() => '', (error: Error) => error.message);

			expect(failure).toContain(`moderation decision failed for ${ids(true).length} comment(s)`);
			expect(failure.split('; ')).toEqual(ids(true).map((id) => expect.stringContaining(`comment ${id}: scores cannot be stored`)));
			expect(sorted((await written()).comments.map((row) => row.id))).toEqual(sorted(ids(false)));
			expect(await channelNow()).toMatchObject({ cursor: null, nextPageToken: null });
		})
	);
});

test('a metered organization pays one credit for each AI decision it stages and parks the rest; nobody else pays', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				account: fc.constantFrom('metered', 'lifetime', 'self-hosted', 'no organization'),
				balance: fc.integer({ min: 1, max: 6 }),
				ruled: fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
				spentElsewhere: fc.boolean()
			}),
			async (world) => {
				const { info, warn, error } = await fresh();
				if (world.account === 'self-hosted') mocks.env.MODERATY_DEPLOYMENT = 'self-hosted';
				await seedChannel({}, world.account === 'no organization' ? null : { creditsRemaining: world.balance, plan: world.account === 'lifetime' ? 'lifetime' : 'free' });
				await seedRule('hold');
				const page = world.ruled.map((ruled, index) => comment(index, { text: `${ruled ? 'spam' : 'words'} ${index}` }));
				serve(listing(page));
				const ruled = page.filter((_, index) => world.ruled[index]).map(({ id }) => id);
				const ai = page.filter((_, index) => !world.ruled[index]).map(({ id }) => id);
				// A self-hosted organization with a purchased balance is metered too.
				const metered = world.account === 'metered' || world.account === 'self-hosted';
				const paid = metered ? ai.slice(0, world.balance) : [];
				const scored = metered ? paid : ai;
				const deferred = ai.length - scored.length;
				const drained = world.spentElsewhere && paid.length > 0;
				if (drained) {
					mocks.scoreComment.mockImplementation(async () => {
						await testDb().db.update(organizations).set({ creditsRemaining: 0 }).where(eq(organizations.id, ORG));
						return { score: 0.1, scores: scoresFor(0.1) };
					});
					await expect(runChannel(CHANNEL)).rejects.toThrow('concurrently');
					expect(await written()).toEqual({ comments: [], actions: [], audit: [], charges: [] });
					expect(await channelNow()).toMatchObject({ cursor: null });
				} else {
					const result = await runChannel(CHANNEL);

					expect(result).toMatchObject({ partial: false, skipped: false });
					expect(result.outOfCredits).toBe(deferred > 0 ? true : undefined);
					expect(loggedFields(deferred > 0 ? warn : info)).toMatchObject({ fetched: String(page.length), skippedAlreadySeen: '0', rescan: 'false' });
					const after = await written();
					expect(sorted(after.comments.map((row) => row.id))).toEqual(sorted([...ruled, ...scored]));
					expect(sorted(after.charges.map((row) => row.refId!))).toEqual(sorted(paid));
					for (const charge of after.charges) expect(charge).toMatchObject({ orgId: ORG, delta: -1, reason: 'consume', refType: 'comment' });
					if (world.account !== 'no organization') expect(await balance()).toBe(world.balance - paid.length);
					expect((await channelNow()).cursor).toBe(deferred > 0 ? null : page.at(-1)!.publishedAt);
					if (deferred > 0) {
						expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${deferred} comment(s) deferred, cursor parked`));
						expect(error).toHaveBeenCalledWith(expect.stringContaining(`out of credits for org ${ORG}`));
					}
				}
			}
		)
	);
});

test('a comment is tone scored below the tone level only for a channel with a protection on, and the scorer gets those protections', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(0, 1), fc.constantFrom(0, 1), async (protectLgbtqia, protectWomen) => {
			await fresh();
			mocks.scoreTone.mockResolvedValue({ score: 0 });
			await seedChannel({ toneLevel: 0, protectLgbtqia, protectWomen });
			serve(listing([comment(0)]));

			await runChannel(CHANNEL);

			const calls = mocks.scoreTone.mock.calls.map((call) => call[3]);
			expect(calls).toEqual(protectLgbtqia || protectWomen ? [{ protectLgbtqia, protectWomen }] : []);
		})
	);
});

const claimArb = fc.constantFrom(
	null,
	null,
	{ status: 'restoring', humanDispatchToken: null, humanDispatchState: null },
	{ status: 'rejected', humanDispatchToken: 'owner', humanDispatchState: 'uncertain' },
	{ status: 'rejected', humanDispatchToken: 'owner', humanDispatchState: 'in_flight' },
	{ status: 'rejected', humanDispatchToken: null, humanDispatchState: 'uncertain' }
);

test('a history rescan decides, charges and enforces each stored comment once, however many runs it takes', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				scanId: fc.option(tokenArb),
				boundary: instantArb,
				page: fc.array(fc.record({ ruled: fc.boolean(), claim: claimArb, prepaid: fc.boolean() }), { minLength: 1, maxLength: 6 }),
				balance: fc.integer({ min: 1, max: 8 }),
				more: fc.boolean(),
				crash: fc.boolean()
			}),
			async (world) => {
				const { info, warn } = await fresh();
				await seedChannel({ historyBoundary: world.boundary, historyScanId: world.scanId }, { creditsRemaining: world.balance });
				await seedRule('hold');
				const page = world.page.map(({ ruled }, index) => comment(index, { text: `${ruled ? 'spam' : 'words'} ${index}` }));
				for (const [index, { claim }] of world.page.entries()) {
					await seedStored([`c${index}`], claim ? { ...claim, decidedBy: 'human' } : {});
				}
				const open = page.filter((_, index) => !world.page[index].claim);
				const ai = open.filter(({ text }) => text.startsWith('words'));
				const ruled = open.filter(({ text }) => text.startsWith('spam')).map(({ id }) => id);
				// Before scans had ids, each comment was charged under its own id. Those charges still cover it.
				const prepaid = world.scanId === null ? ai.filter(({ id }) => world.page[Number(id.slice(1))].prepaid).map(({ id }) => id) : [];
				if (prepaid.length) {
					await testDb().db.insert(creditTransactions).values(prepaid.map((id) => ({ orgId: ORG, delta: -1, reason: 'consume', refType: 'comment', refId: id, createdAt: stamp(0) })));
				}
				const held: string[] = [];
				let crashes = world.crash ? 1 : 0;
				mocks.setModerationStatus.mockImplementation(async (...args: unknown[]) => {
					if (crashes-- > 0) throw new DeadlineExceededError();
					if (args[1] === 'heldForReview') held.push(...(args[0] as string[]));
				});
				mocks.getCommentModerationStatus.mockResolvedValue('published');

				serve(listing(page, world.more ? 'page-2' : null, !world.more));
				const first = await runChannel(CHANNEL);
				if (!first.partial) expect(loggedFields(info, warn)).toMatchObject({ rescan: 'true' });
				await testDb().db.update(organizations).set({ creditsRemaining: 100 }).where(eq(organizations.id, ORG));
				serve(listing(page));
				await runChannel(CHANNEL);
				await runChannel(CHANNEL);

				expect(sorted(mocks.scoreComment.mock.calls.map(([text]) => text as string))).toEqual(sorted(ai.map(({ text }) => text)));
				const after = await written();
				expect(sorted(after.charges.map((row) => row.refId!))).toEqual(sorted(ai.map(({ id }) => (world.scanId === null ? id : `${id}#${world.scanId}`))));
				expect(sorted(held)).toEqual(sorted(ruled));
				for (const [index, { claim }] of world.page.entries()) {
					const row = after.comments.find(({ id }) => id === `c${index}`)!;
					expect(row.scanId).toBe(world.scanId ?? world.boundary);
					expect(row.text).toBe(claim ? 'stored' : page[index].text);
					expect(row.decidedBy).toBe(claim ? 'human' : world.page[index].ruled ? 'rule' : 'ai');
				}
				expect(await channelNow()).toMatchObject({ historyBoundary: null, historyScanId: null, nextPageToken: null, scanCursor: null });
			}
		)
	);
});
