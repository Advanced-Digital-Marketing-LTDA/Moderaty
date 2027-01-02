// Properties of the reply recheck. Only the network is faked: YouTube answers
// through the fake API and the two model calls are stubbed. The recheck, staging,
// enforcement, credit ledger and database are all real.

import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	scoreComment: vi.fn(),
	detectJailbreak: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/moderation', () => ({ scoreComment: mocks.scoreComment, serializeScores: () => '{}' }));
vi.mock('$lib/server/jailbreak', () => ({ detectJailbreak: mocks.detectJailbreak }));

import { channels, comments, moderationActions, organizations, rules, stripeSubscriptionPeriods, youtubeQuotaUsage, creditTransactions } from '$lib/server/db/schema';
import { readYoutubeUnitsToday, YOUTUBE_UNIT_COST } from '$lib/server/quota';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';

import { ChannelDeactivatedError, runEnforcement } from './enforcement';
import { createFakeYoutube, listPage, refusal, type FakeRoute } from './fake-youtube';
import { capReplyDeletes, runReplySweep } from './replySweep';
import type { Decision } from './types';

const TABLES = ['moderation_actions', 'comments', 'audit_log', 'rules', 'channel_allowed_handles', 'channels', 'stripe_subscription_periods', 'credit_transactions', 'organizations', 'youtube_quota_usage'];
setupTestDb(TABLES);

const CHANNEL = 'UC1';
const ORG = 'org-1';
const SECOND = 1000;
const HOUR = 3600 * SECOND;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-07T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

// The injected clock and the global Date are one instant, so the http layer's deadlines agree with the recheck.
let clock = NOW;
const now = () => clock;
function setClock(ms: number) {
	clock = ms;
	vi.setSystemTime(ms);
}

const youtube = createFakeYoutube();

afterAll(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** Fresh database, clock, YouTube and models for one generated case. Returns the console spies and the token source. */
async function fresh() {
	vi.restoreAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	setClock(NOW);
	await wipeTables(TABLES);
	youtube.reset();
	vi.stubGlobal('fetch', youtube.fetch);
	Object.assign(mocks.env, { DRY_RUN: 'false', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '', OPENAI_API_KEY: 'test-openai-key' });
	mocks.scoreComment.mockReset().mockResolvedValue({ score: 0.1, scores: {} });
	mocks.detectJailbreak.mockReset().mockResolvedValue({ flagged: false, confidence: 0.1 });
	const callsWhenAsked: number[] = [];
	return {
		warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
		error: vi.spyOn(console, 'error').mockImplementation(() => {}),
		info: vi.spyOn(console, 'info').mockImplementation(() => {}),
		callsWhenAsked,
		token: async () => {
			callsWhenAsked.push(youtube.requests.length);
			return 'access-token';
		}
	};
}

/** A channel with reply moderation on. Its organization may ingest even at a zero balance: its paid period is fully spent. */
async function arrange(channel: Partial<typeof channels.$inferInsert> = {}, creditsRemaining: number | null = 1000) {
	await testDb().db.insert(organizations).values({ id: ORG, name: 'Org', creditsRemaining });
	if (creditsRemaining !== null) {
		await testDb().db.insert(stripeSubscriptionPeriods).values({
			orgId: ORG, subscriptionId: 'sub-1', invoiceId: 'in-1', periodKey: 'period-1',
			periodStart: iso(NOW - DAY), periodEnd: iso(NOW + 29 * DAY), includedCredits: 100, consumedCredits: 100, status: 'paid'
		});
	}
	await testDb().db.insert(channels).values({
		id: CHANNEL, userId: 'owner-1', orgId: ORG, title: 'Channel', refreshTokenEnc: 'grant',
		moderateRepliesSince: iso(NOW - 6 * HOUR), ...channel
	});
}

async function addRule(action: 'hold' | 'delete') {
	await testDb().db.insert(rules).values({ channelId: CHANNEL, type: 'keyword', pattern: 'spam', action });
}

function resource(id: string, publishedAt: string, author = `viewer-${id}`, text = `words ${id}`) {
	return { id, snippet: { textDisplay: text, publishedAt, authorChannelId: { value: author }, authorDisplayName: `Name ${id}` } };
}

/** A commentThreads item with its replies embedded; `unreachable` replies are counted by YouTube but never listed. */
function thread(id: string, publishedAt: string, replies: unknown[] = [], unreachable = 0) {
	return {
		id,
		snippet: { videoId: 'video-1', totalReplyCount: replies.length + unreachable, topLevelComment: resource(id, publishedAt) },
		...(replies.length ? { replies: { comments: replies } } : {})
	};
}

/** Serves one thread page. Lookups for a thread's replies answer with its embedded ones, so `unreachable` stays unreachable. */
function serve(items: ReturnType<typeof thread>[], nextPageToken: string | null = null) {
	youtube.handlers.threads = () => listPage(items, nextPageToken);
	youtube.handlers.replies = (params) => listPage((items.find((item) => item.id === params.get('parentId'))?.replies?.comments ?? []) as unknown[]);
}

/** One reply from a viewer to a fresh thread, which the recheck will pick up. */
const oneReply = (text = 'words') => [thread('top-1', iso(NOW - 2 * HOUR), [resource('reply-1', iso(NOW - HOUR), 'viewer-b', text)])];

async function row() {
	return (await testDb().db.select().from(channels).where(eq(channels.id, CHANNEL)).get())!;
}

async function position() {
	const { replySweepBoundary: boundary, replySweepPageToken: token, replySweepLastAt: lastAt, replySweepShortfall: shortfall } = await row();
	return { boundary, token, lastAt, shortfall };
}

async function tick(token: () => Promise<string>, deadline = clock + HOUR) {
	return runReplySweep(await row(), token, deadline, now);
}

const stored = () => testDb().db.select().from(comments).all();
const actions = () => testDb().db.select().from(moderationActions).all();
const charges = () => testDb().db.select().from(creditTransactions).all();
const sorted = (values: string[]) => [...values].sort();
const moderated = () => youtube.requests.filter(({ route }) => route === 'moderation').flatMap(({ params }) => params.get('id')!.split(',').map((id) => [id, params.get('moderationStatus')]));
const removed = () => youtube.requests.filter(({ route }) => route === 'remove').map(({ params }) => params.get('id')!);

const tokenArb = fc.stringMatching(/^[a-z0-9]{1,8}$/);

// The gates in the order they are consulted; the first one that applies is the one reported.
const GATES = ['off', 'history-running', 'inactive', 'unpaid', 'dry-run', 'no-time', 'quota-exhausted-today'] as const;

test('a gate that applies skips the check, the first in order giving the reason, with no token, request or write', async () => {
	await fc.assert(
		fc.asyncProperty(fc.subarray([...GATES]), fc.integer({ min: 0, max: 7999 }), fc.nat(5_000_000), async (gates, shortMs, units) => {
			const { token, callsWhenAsked, warn } = await fresh();
			const on = (gate: (typeof GATES)[number]) => gates.includes(gate);
			await arrange(
				{
					...(on('off') ? { moderateRepliesSince: null } : {}),
					...(on('history-running') ? { historyBoundary: iso(NOW - DAY) } : {}),
					...(on('inactive') ? { active: 0 } : {})
				},
				on('unpaid') ? null : 1000
			);
			if (on('dry-run')) mocks.env.DRY_RUN = 'true';
			// Without the gate, the stamp belongs to an earlier Pacific day. Units alone never skip a check.
			await testDb().db.insert(youtubeQuotaUsage).values({ day: '2026-11-07', units, exhaustedAt: on('quota-exhausted-today') ? iso(NOW - HOUR) : null });
			await testDb().db.insert(youtubeQuotaUsage).values({ day: '2026-11-06', units, exhaustedAt: iso(NOW - DAY) });
			const before = await row();

			const result = await tick(token, clock + (on('no-time') ? shortMs : 8000));

			const reason = GATES.find(on);
			if (reason === undefined) {
				expect(result.status).toBe('finished');
				expect(result).not.toHaveProperty('reason');
				expect(callsWhenAsked).toEqual([0]);
				expect(youtube.requests.map(({ route }) => route)).toEqual(['threads']);
			} else {
				expect(result).toMatchObject({ status: 'skipped', reason, fetched: 0 });
				expect(callsWhenAsked).toEqual([]);
				expect(youtube.requests).toEqual([]);
				expect(await row()).toEqual(before);
				if (reason === 'quota-exhausted-today') expect(warn.mock.calls).toEqual([[`reply recheck skipped for channel ${CHANNEL}: YouTube quota was exhausted today`]]);
			}
		})
	);
});

test('a DRY_RUN value other than true or false stops the check with an error', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.string().filter((value) => value !== 'true' && value !== 'false'), { nil: undefined }), async (value) => {
			const { token } = await fresh();
			await arrange();
			mocks.env.DRY_RUN = value;

			await expect(tick(token)).rejects.toThrow('DRY_RUN must be true or false');

			expect(youtube.requests).toEqual([]);
		})
	);
});

const ageArb = (hours: number) => fc.oneof(fc.constant(hours * HOUR), fc.integer({ min: hours * HOUR - 5, max: hours * HOUR + 5 }), fc.integer({ min: 0, max: 10 * DAY }));

test('a pass resumes while young, restarts when stale or unrecorded, waits an hour between passes and checkpoints where it got to', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				boundaryAge: fc.option(fc.integer({ min: HOUR, max: 9 * DAY })),
				token: fc.option(tokenArb),
				lastAge: fc.option(fc.oneof(ageArb(1), ageArb(6))),
				shortfall: fc.option(fc.nat(50)),
				sinceAge: fc.integer({ min: 2 * HOUR, max: 10 * DAY }),
				nextToken: fc.option(tokenArb),
				reachesOlder: fc.boolean(),
				unreachable: fc.nat(3),
				fetchTakes: fc.integer({ min: 0, max: 5 * SECOND })
			}),
			async (world) => {
				const { token, warn, callsWhenAsked } = await fresh();
				const prior = {
					boundary: world.boundaryAge === null ? null : iso(NOW - world.boundaryAge),
					token: world.token,
					lastAt: world.lastAge === null ? null : iso(NOW - world.lastAge),
					shortfall: world.shortfall
				};
				await arrange({ moderateRepliesSince: iso(NOW - world.sinceAge), replySweepBoundary: prior.boundary, replySweepPageToken: prior.token, replySweepLastAt: prior.lastAt, replySweepShortfall: prior.shortfall });
				const resumes = prior.boundary !== null && world.lastAge !== null && world.lastAge <= 6 * HOUR;
				const idle = prior.boundary === null && world.lastAge !== null && world.lastAge < HOUR;
				const pass = resumes
					? { boundary: prior.boundary!, token: prior.token, lastAt: prior.lastAt!, shortfall: prior.shortfall ?? 0 }
					: { boundary: iso(Math.max(NOW - 72 * HOUR, NOW - world.sinceAge)), token: null, lastAt: iso(NOW), shortfall: 0 };
				const threadAt = iso(Date.parse(pass.boundary) + SECOND);
				const items = [thread('top-1', threadAt, [], world.unreachable), ...(world.reachesOlder ? [thread('top-old', iso(Date.parse(pass.boundary) - SECOND))] : [])];
				serve(items, world.nextToken);
				const answer = youtube.handlers.threads;
				youtube.handlers.threads = (params) => {
					setClock(NOW + world.fetchTakes);
					return answer(params);
				};

				const result = await tick(token);

				if (idle) {
					expect(result).toMatchObject({ status: 'idle', fetched: 0, shortfall: prior.shortfall ?? 0 });
					expect(callsWhenAsked).toEqual([]);
					expect(youtube.requests).toEqual([]);
					expect(await position()).toEqual(prior);
				} else {
					const finished = world.reachesOlder || world.nextToken === null;
					const shortfall = pass.shortfall + world.unreachable;
					expect(callsWhenAsked).toEqual([0]);
					expect(youtube.requests[0].params.get('pageToken')).toBe(pass.token);
					expect(result).toMatchObject({ status: finished ? 'finished' : 'advanced', shortfall });
					expect(await position()).toEqual(
						finished ? { boundary: null, token: null, lastAt: iso(NOW + world.fetchTakes), shortfall } : { boundary: pass.boundary, token: world.nextToken, lastAt: pass.lastAt, shortfall }
					);
					const unrecorded = prior.boundary !== null && prior.lastAt === null;
					expect(warn.mock.calls.filter(([message]) => String(message).includes('no recorded start'))).toHaveLength(unrecorded ? 1 : 0);
				}
			}
		)
	);
});

// 'at enable' is published at the very instant replies were turned on; 'too old' just before it.
const replyArb = fc.record({ kind: fc.constantFrom('viewer', 'viewer', 'viewer', 'at enable', 'owner', 'too old'), ruled: fc.boolean(), stored: fc.boolean() });
// Mostly small pages, plus pages of new viewer replies around one check's cap of 100.
const crowdArb = fc.array(fc.record({ kind: fc.constant('viewer'), ruled: fc.boolean(), stored: fc.constant(false) }), { minLength: 98, maxLength: 104, size: 'max' });
const repliesArb = fc.oneof({ arbitrary: fc.array(replyArb, { maxLength: 8 }), weight: 8 }, { arbitrary: crowdArb, weight: 1 });

test('each new viewer reply since replies were turned on is stored and charged once, up to 100 a check and to what the balance pays', async () => {
	await fc.assert(
		fc.asyncProperty(repliesArb, fc.oneof(fc.integer({ min: 0, max: 6 }), fc.constant(500)), fc.nat(2), fc.nat(3), fc.boolean(), async (replies, balance, unreachable, shortfall, listedTwice) => {
			const { token, warn } = await fresh();
			await arrange({ replySweepBoundary: iso(NOW - 6 * HOUR), replySweepLastAt: iso(NOW - HOUR), replySweepShortfall: shortfall }, balance);
			await addRule('hold');
			const items = replies.map((reply, index) => ({
				...reply,
				id: `r${String(index).padStart(3, '0')}`,
				publishedAt: iso(reply.kind === 'too old' ? NOW - 6 * HOUR - 1 : reply.kind === 'at enable' ? NOW - 6 * HOUR : NOW - 5 * HOUR + index * SECOND),
				author: reply.kind === 'owner' ? CHANNEL : `viewer-${index}`
			}));
			if (items.some((item) => item.stored)) {
				await testDb().db.insert(comments).values(items.filter((item) => item.stored).map(({ id }) => ({ id, channelId: CHANNEL, text: 'stored', publishedAt: iso(NOW), status: 'approved', decidedBy: 'ai' })));
			}
			const listed = thread('top-1', iso(NOW - 5 * HOUR), items.map((item) => resource(item.id, item.publishedAt, item.author, `${item.ruled ? 'spam' : 'words'} ${item.id}`)), unreachable);
			// A page can list one thread twice; its replies still count once.
			const copies = listedTwice ? 2 : 1;
			serve(Array.from({ length: copies }, () => listed));
			const unstored = items.filter((item) => (item.kind === 'viewer' || item.kind === 'at enable') && !item.stored);
			const batch = unstored.slice(0, 100);
			const ai = batch.filter((item) => !item.ruled).map(({ id }) => id);
			const paid = ai.slice(0, balance);
			const deferred = ai.length - paid.length;
			const staged = batch.filter((item) => item.ruled || paid.includes(item.id)).map(({ id }) => id);
			const storedBefore = items.filter((item) => item.stored).map(({ id }) => id);

			const result = await tick(token);

			const owners = items.filter((item) => item.kind === 'owner').length;
			expect(result).toMatchObject({ fetched: copies * (1 + items.length - owners), fresh: unstored.length, ownRepliesSkipped: copies * owners, staged: staged.length, deferred });
			const rows = await stored();
			expect(sorted(rows.map((r) => r.id))).toEqual(sorted([...storedBefore, ...staged]));
			for (const added of rows.filter((r) => staged.includes(r.id))) expect(added.parentId).toBe('top-1');
			expect(sorted((await charges()).map((charge) => charge.refId!))).toEqual(sorted(paid));
			expect(mocks.scoreComment).toHaveBeenCalledTimes(paid.length);
			// A check that runs out of credits leaves its holds staged, and the next enforcement run sends them.
			if (deferred > 0) await runEnforcement(CHANNEL, 'access-token', clock + HOUR, ORG, 0);
			expect(sorted(moderated().map(([id]) => id!))).toEqual(sorted(batch.filter((item) => item.ruled).map(({ id }) => id)));
			const held = deferred === 0 && unstored.length > 100;
			// A held page is read again, so its unreachable replies are not counted yet.
			const total = held ? shortfall : shortfall + copies * unreachable;
			expect(result.shortfall).toBe(total);
			if (deferred > 0) {
				expect(result).toMatchObject({ status: 'abandoned', reason: `out of credits: ${deferred} reply(ies) deferred` });
				expect(await position()).toEqual({ boundary: null, token: null, lastAt: iso(NOW), shortfall: total });
				expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${deferred} reply(ies) deferred for lack of credits`));
			} else if (held) {
				expect(result.status).toBe('held');
				expect(await position()).toEqual({ boundary: iso(NOW - 6 * HOUR), token: null, lastAt: iso(NOW - HOUR), shortfall });
				const rest = await tick(token);
				expect(rest.fresh).toBe(unstored.length - 100);
			} else {
				expect(result.status).toBe('finished');
			}
		})
	);
});

test('replies another run stores mid-check stop the pass where it was', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.nat(), async (replies, pick) => {
			const { token } = await fresh();
			await arrange();
			const ids = Array.from({ length: replies }, (_, i) => `reply-${i}`);
			const taken = ids.slice(0, 1 + (pick % replies));
			serve([thread('top-1', iso(NOW - 2 * HOUR), ids.map((id) => resource(id, iso(NOW - HOUR), 'viewer-b', 'words')))]);
			const client = testDb().client;
			const execute = client.execute.bind(client);
			let raced = false;
			vi.spyOn(client, 'execute').mockImplementation((async (statement: { sql: string }) => {
				const result = await execute(statement);
				// Right after the pass has picked its fresh replies, another run stores some of them.
				if (!raced && statement.sql.includes('from "comments"')) {
					raced = true;
					await testDb().db.insert(comments).values(taken.map((id) => ({ id, channelId: CHANNEL, text: 'stored', publishedAt: iso(NOW), status: 'approved', decidedBy: 'ai' })));
				}
				return result;
			}) as never);

			await expect(tick(token)).rejects.toThrow(`reply recheck staged ${replies - taken.length} of ${replies} fresh replies for channel ${CHANNEL}; not advancing`);

			expect(await position()).toEqual({ boundary: iso(NOW - 6 * HOUR), token: null, lastAt: iso(NOW), shortfall: 0 });
		})
	);
});

const COSTS: Record<FakeRoute, number> = {
	token: 0,
	threads: YOUTUBE_UNIT_COST['commentThreads.list'],
	replies: YOUTUBE_UNIT_COST['comments.list'],
	identities: YOUTUBE_UNIT_COST['comments.list'],
	listing: YOUTUBE_UNIT_COST['channels.list'],
	moderation: YOUTUBE_UNIT_COST['comments.setModerationStatus'],
	remove: YOUTUBE_UNIT_COST['comments.delete']
};

test('a check sends at most ten reply deletes, hides the rest, and records the units of every request it made', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 16 }), fc.nat(3), async (size, unreachable) => {
			const { token } = await fresh();
			await arrange();
			await addRule('delete');
			const ids = Array.from({ length: size }, (_, index) => `r${String(index).padStart(2, '0')}`);
			serve([thread('top-1', iso(NOW - 2 * HOUR), ids.map((id) => resource(id, iso(NOW - HOUR), `viewer-${id}`, 'spam')), unreachable)]);
			const unitsBefore = await readYoutubeUnitsToday(testDb().db, NOW);

			await tick(token);

			const units = (await readYoutubeUnitsToday(testDb().db, NOW)) - unitsBefore;
			expect(units).toBe(youtube.requests.reduce((sum, { route }) => sum + COSTS[route], 0));
			await runEnforcement(CHANNEL, 'access-token', clock + HOUR, ORG, 0);
			expect(sorted(removed())).toEqual(ids.slice(0, 10));
			expect(sorted(moderated().map(([id, status]) => `${id}:${status}`))).toEqual(ids.slice(10).map((id) => `${id}:rejected`));
			expect((await actions()).filter(({ state }) => state !== 'completed')).toEqual([]);
		})
	);
});

const decisionArb = fc.record({ reply: fc.boolean(), youtubeAction: fc.constantFrom('delete', 'delete', 'delete', 'hold', 'reject', null), reason: fc.oneof(fc.constant(''), tokenArb) });

test('capping reply deletes turns each one past the tenth into a reject and changes nothing else', () => {
	fc.assert(
		fc.property(fc.array(decisionArb, { maxLength: 60, size: 'max' }), (shapes) => {
			const input = shapes.map(({ reply, youtubeAction, reason }, index): Decision => ({
				comment: { id: `c${index}`, threadId: 'top', videoId: null, authorChannelId: 'author', authorName: 'Ann', text: 'words', publishedAt: iso(NOW), ...(reply ? { parentId: 'top' } : {}) },
				status: 'held', decidedBy: 'rule', matchedRuleId: 1, aiScore: null, auditAction: youtubeAction ?? 'approve', reason, youtubeAction
			}));
			const snapshot = structuredClone(input);
			let replyDeletes = 0;
			const expected = input.map((decision) => {
				if (!decision.comment.parentId || decision.youtubeAction !== 'delete' || ++replyDeletes <= 10) return decision;
				const note = 'delete budget reached, hidden instead';
				return { ...decision, status: 'rejected', auditAction: 'reject', youtubeAction: 'reject', reason: decision.reason ? `${decision.reason}; ${note}` : note };
			});

			expect(capReplyDeletes(input)).toEqual(expected);
			expect(input).toEqual(snapshot);
		})
	);
});

const IN_FLIGHT = { replySweepBoundary: iso(NOW - 6 * HOUR), replySweepPageToken: 'page-2', replySweepLastAt: iso(NOW - HOUR / 2), replySweepShortfall: 0 };
const UNMOVED = { boundary: IN_FLIGHT.replySweepBoundary, token: 'page-2', lastAt: IN_FLIGHT.replySweepLastAt, shortfall: 0 };

const change = (values: Partial<typeof channels.$inferInsert>) => testDb().db.update(channels).set(values).where(eq(channels.id, CHANNEL));

test('a quota refusal stamps the day, keeps the pass in flight and reaches the caller, even when the stamp fails', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('quotaExceeded', 'dailyLimitExceeded'), fc.constantFrom('threads', 'moderation'), fc.boolean(), async (why, route, stampFails) => {
			const { token, error } = await fresh();
			await arrange(IN_FLIGHT);
			await addRule('hold');
			serve(oneReply('spam'));
			youtube.handlers[route] = () => refusal(403, why);
			// Only the stamp's insert fails; every other statement runs as usual.
			const client = testDb().client;
			const execute = client.execute.bind(client);
			const stamping = vi.spyOn(client, 'execute').mockImplementation((async (statement: { sql: string }) => {
				if (stampFails && /insert into\s+[`"]?youtube_quota_usage/i.test(statement.sql)) throw new Error('database is locked');
				return execute(statement as never);
			}) as never);

			const failure = await tick(token).then(() => '', (thrown: Error) => thrown.message);
			stamping.mockRestore();

			expect(failure).toContain(why);
			expect(await position()).toEqual(UNMOVED);
			expect((await actions()).map(({ state }) => state)).toEqual(route === 'moderation' ? ['dispatched'] : []);
			const stamp = await testDb().db.select().from(youtubeQuotaUsage).get();
			expect(stamp?.exhaustedAt ?? null).toBe(stampFails ? null : iso(NOW));
			expect(error).toHaveBeenCalledWith(
				expect.stringContaining(stampFails ? 'could not stamp quota exhaustion' : 'reply recheck stopped: quota exhausted'),
				...(stampFails ? [expect.anything()] : [])
			);
			// The operator is told about actions still waiting only when there are some.
			expect(error.mock.calls.join().includes('actions stay dispatched')).toBe(route === 'moderation');
		})
	);
});

test('a listing that fails for any reason but quota reaches the caller and stamps no day exhausted', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(400, 403, 404, 500), tokenArb, async (status, why) => {
			const { token } = await fresh();
			await arrange(IN_FLIGHT);
			youtube.handlers.threads = () => refusal(status, `other-${why}`);

			await expect(tick(token)).rejects.toThrow(String(status));

			expect(await position()).toEqual(UNMOVED);
			expect((await testDb().db.select().from(youtubeQuotaUsage).all()).filter(({ exhaustedAt }) => exhaustedAt !== null)).toEqual([]);
		})
	);
});

test('running out of time or losing the channel stops the pass at its start, without logging an enforcement failure', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('deadline', 'deactivated'), fc.constantFrom('threads', 'moderation'), async (why, route) => {
			const { token, error } = await fresh();
			await arrange();
			await addRule('hold');
			serve(oneReply('spam'), 'page-2');
			const answer = youtube.handlers[route];
			youtube.handlers[route] = async (params) => {
				if (why === 'deactivated') await change({ active: 0 });
				else {
					// Past the 10 s budget of one check, and then the request fails.
					setClock(NOW + 11 * SECOND);
					throw new TypeError('fetch failed');
				}
				return answer(params);
			};

			const run = tick(token);

			if (why === 'deadline') await expect(run).resolves.toMatchObject({ status: 'partial', reason: 'deadline' });
			else await expect(run).rejects.toBeInstanceOf(ChannelDeactivatedError);
			expect(await position()).toEqual({ boundary: iso(NOW - 6 * HOUR), token: null, lastAt: iso(NOW), shortfall: 0 });
			expect(error).not.toHaveBeenCalledWith(expect.stringContaining('enforcement failed'), expect.anything());
		})
	);
});

test('a failed reply write is parked for the owner, except a credential or throttling failure, which is reported and retried later', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(204, 400, 403, 500, 503, 401, 429), async (status) => {
			const { token, error } = await fresh();
			await arrange();
			await addRule('hold');
			serve(oneReply('spam'));
			if (status !== 204) youtube.handlers.moderation = () => refusal(status, 'synthetic');

			const result = await tick(token);

			expect(result.status).toBe('finished');
			const failed = status === 401 || status === 429;
			const parked = status !== 204 && !failed;
			expect(result.replyActionFailures).toBe(parked ? 1 : undefined);
			expect('replyActionFailures' in result).toBe(parked);
			if (failed) expect(result.enforcementError).toContain(String(status));
			else expect(result.enforcementError).toBeUndefined();
			expect(result.acted).toBe(status === 204 ? 1 : 0);
			expect((await actions()).map(({ state }) => state)).toEqual([status === 204 ? 'completed' : parked ? 'failed' : 'dispatched']);
			if (failed) expect(error).toHaveBeenCalledWith(expect.stringContaining('enforcement failed'), expect.any(Error));
		})
	);
});

test('a change to the pass made while YouTube was answering wins over the checkpoint', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(
				{ moderateRepliesSince: iso(NOW - 2 * HOUR) },
				{ replySweepPageToken: 'other-token' },
				{ replySweepPageToken: null },
				{ replySweepBoundary: iso(NOW - DAY) },
				{ replySweepBoundary: null },
				{ leaseExpiresAt: iso(NOW + 5 * 60 * SECOND) },
				{ historyBoundary: iso(NOW - HOUR) }
			),
			fc.option(tokenArb),
			async (concurrent, nextToken) => {
				const { token } = await fresh();
				await arrange(IN_FLIGHT);
				serve([thread('top-1', iso(NOW - 2 * HOUR))], nextToken);
				const answer = youtube.handlers.threads;
				let changed: Awaited<ReturnType<typeof row>>;
				youtube.handlers.threads = async (params) => {
					await change(concurrent);
					changed = await row();
					return answer(params);
				};

				await expect(tick(token)).rejects.toThrow(`reply recheck checkpoint changed for channel ${CHANNEL} — aborting`);

				expect(await row()).toEqual(changed!);
			}
		)
	);
});
