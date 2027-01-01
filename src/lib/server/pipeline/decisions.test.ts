import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

const mocks = vi.hoisted(() => ({
	detectJailbreak: vi.fn(),
	scoreComment: vi.fn(),
	scoreTone: vi.fn(),
	fetchVideoMetadata: vi.fn(),
	fetchAuthorHandles: vi.fn(),
	resolveHandleChannelId: vi.fn(),
	checkSync: vi.fn(() => ({ status: 'safe' }))
}));

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('recheck', () => ({ checkSync: mocks.checkSync }));
vi.mock('$lib/server/jailbreak', () => ({ detectJailbreak: mocks.detectJailbreak }));
vi.mock('$lib/server/tone', () => ({ scoreTone: mocks.scoreTone }));
vi.mock('$lib/server/moderation', async (original) => ({ ...(await original<typeof import('$lib/server/moderation')>()), scoreComment: mocks.scoreComment }));
vi.mock('$lib/server/youtube', async (original) => ({
	...(await original<typeof import('$lib/server/youtube')>()),
	fetchVideoMetadata: mocks.fetchVideoMetadata,
	fetchAuthorHandles: mocks.fetchAuthorHandles,
	resolveHandleChannelId: mocks.resolveHandleChannelId
}));
vi.mock('$lib/server/billing/unlimitedAccess', () => ({ orgHasUnlimitedAccess: async () => false }));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channelAllowedHandles, comments, organizations, rules } from '$lib/server/db/schema';
import { DeadlineExceededError } from '$lib/server/http';
import { prepareRules } from '$lib/server/rules';
import type { NewComment } from '$lib/server/youtube';
import { decide } from './decisions';
import { decideNewComments } from './scoring';
import type { AiOptions, Decision } from './types';

const TABLES = ['comments', 'rules', 'channel_allowed_handles', 'organizations'];
setupTestDb(TABLES);

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

const round = (score: number) => Math.round(score * 100) / 100;
// Scores on and around the published band edges, plus any score.
const scoreArb = fc.oneof(
	fc.constantFrom(0, 0.5, 0.504999, 0.505, 0.51, 0.7549, 0.755, 0.76, 0.9449, 0.945, 0.95, 1),
	fc.double({ min: 0, max: 1, noNaN: true })
);
const comment = (overrides: Partial<NewComment> = {}): NewComment => ({
	id: 'c1', threadId: 'c1', videoId: 'v1', authorChannelId: 'viewer', authorName: 'Viewer', text: 'some words', publishedAt: '2026-01-04T00:00:00.000Z', ...overrides
});
const unprotected = () => ({ byChannelId: new Map<string, string>(), unresolved: false, configured: false });
const options = (overrides: Partial<AiOptions> = {}): AiOptions => ({ protections: { protectLgbtqia: 0, protectWomen: 0 }, deadline: undefined, openAiKey: 'sk-test', ...overrides });
const scored = (score: number) => ({ score, scores: { harassment: score, hate: score } });
const outcome = ({ status, auditAction, youtubeAction }: Decision) => [status, auditAction, youtubeAction];

/** What the published bands say for the safety classifier and for the tone pass, which only ever hides. */
const SAFETY = (s: number) => (s >= 0.95 ? ['rejected', 'ban', 'ban'] : s >= 0.76 ? ['deleted', 'delete', 'delete'] : s >= 0.51 ? ['pending', 'queue', 'hold'] : ['approved', 'approve', null]);
const TONE = (s: number) => (s >= 0.76 ? ['held', 'hold', 'hold'] : SAFETY(s));

test('the stronger signal decides by its band, a tie goes to the safety score, and tone never deletes or bans', async () => {
	await fc.assert(
		fc.asyncProperty(scoreArb, fc.option(scoreArb, { nil: null }), fc.string(), fc.string(), fc.constantFrom(0, 1), fc.constantFrom(0, 1), async (safety, tone, text, videoTitle, protectLgbtqia, protectWomen) => {
			vi.clearAllMocks();
			mocks.detectJailbreak.mockResolvedValue({ flagged: false, confidence: 0.2 });
			mocks.scoreComment.mockResolvedValue(scored(safety));
			mocks.scoreTone.mockResolvedValue({ score: tone });
			const context = tone === null ? null : { context: { videoTitle, videoDescription: 'd' } };
			const protections = { protectLgbtqia, protectWomen };
			const budget = { remaining: 3 };
			const subject = comment({ text });
			const decision = await decide(subject, [], unprotected(), context, budget, options({ protections, deadline: 12345, openAiKey: 'sk-org' }));

			const s = round(safety);
			const toneRuns = tone !== null && s < 0.76;
			const toneWins = toneRuns && round(tone) > s;
			const used = toneWins ? round(tone) : s;
			expect(outcome(decision)).toEqual(toneWins ? TONE(used) : SAFETY(used));
			expect(decision).toMatchObject({ decidedBy: 'ai', matchedRuleId: null, billable: true, comment: subject });
			expect(decision.reason).toBe(`${toneWins ? 'tone' : 'ai'} score ${used.toFixed(2)}`);
			expect(JSON.parse(decision.aiScore!)).toEqual(scored(safety).scores);
			expect(budget.remaining).toBe(2);
			expect(mocks.detectJailbreak.mock.calls).toEqual([[text, 'sk-org', 12345]]);
			expect(mocks.scoreComment.mock.calls).toEqual([[text, 12345, 'sk-org']]);
			expect(mocks.scoreTone.mock.calls).toEqual(toneRuns ? [[text, context!.context, 12345, protections, 'sk-org']] : []);
		}),
		{ numRuns: 400 }
	);
});

test('a flagged jailbreak goes to a person unscored', async () => {
	await fc.assert(
		fc.asyncProperty(fc.double({ min: 0.7, max: 1, noNaN: true }), fc.boolean(), async (confidence, withTone) => {
			vi.clearAllMocks();
			mocks.detectJailbreak.mockResolvedValue({ flagged: true, confidence });
			const decision = await decide(comment(), [], unprotected(), withTone ? { context: { videoTitle: '', videoDescription: '' } } : null, { remaining: 1 }, options());
			expect(outcome(decision)).toEqual(['pending', 'queue', 'hold']);
			expect(decision).toMatchObject({ decidedBy: 'ai', aiScore: null, billable: true });
			expect(decision.reason).toContain(confidence.toFixed(2));
			expect(mocks.scoreComment).not.toHaveBeenCalled();
			expect(mocks.scoreTone).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

test('any AI failure holds the comment for a person without leaking the error, and a deadline aborts instead', async () => {
	const secretArb = fc.stringMatching(/^sk-[A-Za-z0-9]{12}$/);
	const errorArb = fc.tuple(secretArb, fc.constantFrom('error', 'object', 'string')).map(([secret, shape]) => ({
		secret,
		error: shape === 'error' ? new Error(`Authorization: Bearer ${secret}`) : shape === 'object' ? { request: { headers: { authorization: secret } } } : secret
	}));
	await fc.assert(
		fc.asyncProperty(errorArb, fc.constantFrom('key', 'jailbreak', 'safety', 'tone'), fc.boolean(), async ({ secret, error }, stage, expired) => {
			vi.clearAllMocks();
			const failure = expired ? new DeadlineExceededError() : error;
			mocks.detectJailbreak.mockImplementation(async () => {
				if (stage === 'jailbreak') throw failure;
				return { flagged: false, confidence: 0 };
			});
			mocks.scoreComment.mockImplementation(async () => {
				if (stage === 'safety') throw failure;
				return scored(0.1);
			});
			mocks.scoreTone.mockImplementation(async () => {
				if (stage === 'tone') throw failure;
				return { score: 0 };
			});
			const run = decide(comment(), [], unprotected(), { context: { videoTitle: '', videoDescription: '' } }, { remaining: 1 }, options(stage === 'key' ? { openAiKey: undefined } : {}));
			if (expired && stage !== 'key') return void (await expect(run).rejects.toBe(failure));
			const decision = await run;
			expect(outcome(decision)).toEqual(['pending', 'queue', 'hold']);
			expect(decision).toMatchObject({ decidedBy: 'none', matchedRuleId: null, aiScore: null, billable: true });
			expect(decision.reason).toMatch(/^ai unavailable: (?!undefined)\w/);
			expect(JSON.stringify(decision)).not.toContain(secret);
			const reached = { key: 0, jailbreak: 1, safety: 2, tone: 3 }[stage];
			expect([mocks.detectJailbreak, mocks.scoreComment, mocks.scoreTone].map((mock) => mock.mock.calls.length)).toEqual([1, 2, 3].map((step) => (step <= reached ? 1 : 0)));
		}),
		{ numRuns: 100 }
	);
});

test('a rule’s stored reason carries at most the first 80 characters of its pattern', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z]{1,256}$/, { size: 'max' }), async (pattern) => {
			const prepared = prepareRules([{ id: 7, type: 'keyword', pattern, action: 'hold' }]);
			const decision = await decide(comment({ text: pattern }), prepared, unprotected(), null, { remaining: 0 }, options());

			expect(decision.reason).toBe(`rule #7 (keyword: ${pattern.slice(0, 80)})`);
		})
	);
});

const RULE_OUTCOMES = { hold: ['held', 'hold', 'hold'], reject: ['rejected', 'reject', 'reject'], delete: ['deleted', 'delete', 'delete'], ban: ['rejected', 'ban', 'ban'] } as const;
const WORDS = ['alpha', 'bravo', 'charlie'];
const AUTHORS = ['', 'ann', 'bob', 'cat'];
const subjectArb = fc.record({ author: fc.constantFrom(...AUTHORS), word: fc.constantFrom(...WORDS, 'delta'), posesAs: fc.constantFrom(...AUTHORS) });

test('protection beats rules, rules beat AI, and only unmatched comments spend the AI budget', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(subjectArb, { minLength: 1, maxLength: 6 }),
			fc.subarray(WORDS),
			fc.array(fc.constantFrom('hold', 'reject', 'delete', 'ban'), { minLength: 3, maxLength: 3 }),
			fc.record({ protectedAuthors: fc.subarray(AUTHORS.slice(1)), unresolved: fc.boolean() }),
			fc.constantFrom(0, Number.NaN, 1, 2, 3, Number.POSITIVE_INFINITY),
			async (subjects, ruled, actions, protection, credit) => {
				vi.clearAllMocks();
				mocks.detectJailbreak.mockResolvedValue({ flagged: false, confidence: 0 });
				mocks.scoreComment.mockResolvedValue(scored(0.1));
				const prepared = prepareRules(ruled.map((pattern, i) => ({ id: i + 1, type: 'keyword', pattern, action: actions[i] })));
				const allowlist = {
					byChannelId: new Map(protection.protectedAuthors.map((id) => [id, `handle-${id}`])),
					unresolved: protection.unresolved,
					configured: protection.protectedAuthors.length > 0 || protection.unresolved
				};
				const budget = { remaining: credit };
				// Display names copy a protected handle; only the verified id may count.
				const list = subjects.map((s, i) => comment({ id: `c${i}`, authorChannelId: s.author, authorName: `@handle-${s.posesAs}`, text: `say ${s.word} now` }));
				const decisions = await Promise.all(list.map((c) => decide(c, prepared, allowlist, null, budget, options())));

				let available = Number.isNaN(credit) ? 0 : credit;
				let ai = 0;
				decisions.forEach((decision, i) => {
					const { author, word } = subjects[i];
					let billed = false;
					const ruleIndex = ruled.indexOf(word);
					if (protection.protectedAuthors.includes(author)) {
						expect(outcome(decision)).toEqual(['approved', 'approve', null]);
						expect(decision).toMatchObject({ decidedBy: 'allowlist', comment: { authorHandle: `handle-${author}` } });
					} else if (protection.unresolved || (allowlist.configured && !author)) {
						expect(outcome(decision)).toEqual(['pending', 'queue', 'hold']);
						expect(decision.decidedBy).toBe('none');
					} else if (ruleIndex >= 0) {
						expect(outcome(decision)).toEqual(RULE_OUTCOMES[actions[ruleIndex] as keyof typeof RULE_OUTCOMES]);
						expect(decision).toMatchObject({ decidedBy: 'rule', matchedRuleId: ruleIndex + 1, comment: list[i] });
						expect(decision.reason).toContain(word);
					} else if (available > 0) {
						available -= 1;
						ai += 1;
						expect(decision).toMatchObject({ decidedBy: 'ai', billable: true });
						billed = true;
					} else {
						expect(outcome(decision)).toEqual(['pending', null, null]);
						expect(decision).toMatchObject({ deferred: true, decidedBy: 'none' });
					}
					expect(decision.billable).toBe(billed ? true : undefined);
				});
				expect(mocks.scoreComment).toHaveBeenCalledTimes(ai);
				expect(budget.remaining).toBe(Number.isNaN(credit) ? Number.NaN : credit - ai);
			}
		),
		{ numRuns: 200 }
	);
});

const pageArb = fc.array(fc.record({ id: fc.nat(8), author: fc.nat(3), video: fc.option(fc.nat(2), { nil: null }), ruled: fc.boolean() }), { minLength: 1, maxLength: 8 });
const settingsArb = fc.record({
	toneLevel: fc.constantFrom(0, 1, 2, 3),
	protectLgbtqia: fc.constantFrom(0, 0, 1),
	protectWomen: fc.constantFrom(0, 0, 1),
	stored: fc.subarray([0, 1, 2, 3, 4, 5, 6, 7, 8]),
	rescore: fc.boolean(),
	credits: fc.option(fc.nat(5), { nil: null }),
	consumeCredits: fc.boolean(),
	metadata: fc.constantFrom('ok', 'ok', 'fails', 'deadline')
});

test('a page is scored once per new comment, with this channel’s rules, its org’s credit and video context', async () => {
	await fc.assert(
		fc.asyncProperty(pageArb, settingsArb, async (specs, settings) => {
			vi.clearAllMocks();
			await wipeTables(TABLES);
			const db = testDb().db;
			await db.insert(organizations).values({ id: 'org', name: 'Org', creditsRemaining: settings.credits });
			await db.insert(rules).values([
				{ channelId: 'mine', type: 'regex', pattern: 'ruled', action: 'reject', createdAt: '2026-01-01T00:00:00.000Z' },
				{ channelId: 'other', type: 'keyword', pattern: 'words', action: 'ban', createdAt: '2026-01-01T00:00:00.000Z' }
			]);
			for (const n of settings.stored) await db.insert(comments).values({ id: `c${n}`, channelId: 'mine', status: 'approved', decidedBy: 'ai', text: '', publishedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' });
			mocks.detectJailbreak.mockResolvedValue({ flagged: false, confidence: 0 });
			mocks.scoreComment.mockResolvedValue(scored(0.1));
			mocks.scoreTone.mockResolvedValue({ score: 0 });
			mocks.fetchAuthorHandles.mockResolvedValue(new Map([['a0', 'handle0']]));
			mocks.fetchVideoMetadata.mockImplementation(async () => {
				if (settings.metadata === 'deadline') throw new DeadlineExceededError();
				if (settings.metadata === 'fails') throw new Error('videos.list failed');
				return new Map([['v0', { title: 'title 0', description: 'about 0' }]]);
			});
			const page = specs.map((s) => Object.freeze(comment({ id: `c${s.id}`, threadId: `c${s.id}`, authorChannelId: `a${s.author}`, videoId: s.video === null ? null : `v${s.video}`, text: s.ruled ? `ruled words ${s.id}` : `plain words ${s.id}` })));
			const run = decideNewComments('mine', { comments: page, nextPageToken: null, reachedCursor: true }, {
				accessToken: 'token', toneLevel: settings.toneLevel, protections: settings, openAiKey: 'sk-org', deadline: undefined,
				rescore: settings.rescore, orgId: 'org', scanStamp: null, consumeCredits: settings.consumeCredits
			});

			const fresh = specs.filter((s, i) => specs.findIndex((other) => other.id === s.id) === i && (settings.rescore || !settings.stored.includes(s.id)));
			const toneOn = settings.toneLevel >= 2 || settings.protectLgbtqia === 1 || settings.protectWomen === 1;
			const videos = [...new Set(fresh.flatMap((s) => (s.video === null ? [] : [`v${s.video}`])))];
			const asksVideos = toneOn && videos.length > 0;
			if (asksVideos && settings.metadata === 'deadline') return void (await expect(run).rejects.toBeInstanceOf(DeadlineExceededError));
			const result = await run;
			expect(mocks.fetchVideoMetadata.mock.calls.map((call) => call[0])).toEqual(asksVideos ? [videos] : []);

			const lost = asksVideos && settings.metadata === 'fails';
			const unruled = fresh.filter((s) => !s.ruled);
			const metered = settings.consumeCredits && settings.credits !== null;
			const scoredCount = lost ? 0 : metered ? Math.min(unruled.length, settings.credits!) : unruled.length;
			expect(result.failures).toEqual([]);
			expect(result.deferred).toBe(lost ? 0 : unruled.length - scoredCount);
			expect(mocks.scoreComment).toHaveBeenCalledTimes(scoredCount);
			expect(mocks.scoreTone).toHaveBeenCalledTimes(toneOn ? scoredCount : 0);
			expect(result.decisions.filter((d) => d.decidedBy === 'rule').map((d) => d.comment.id)).toEqual(fresh.filter((s) => s.ruled).map((s) => `c${s.id}`));
			expect(result.decisions.filter((d) => d.decidedBy === 'none').map((d) => d.comment.id)).toEqual(lost ? unruled.map((s) => `c${s.id}`) : []);
			expect(result.decisions).toHaveLength(fresh.length - result.deferred);
			// Each unsafe pattern check is costly, so a rule is prepared once per page.
			expect(mocks.checkSync).toHaveBeenCalledTimes(1);
			for (const [text, context] of mocks.scoreTone.mock.calls) {
				const video = specs.find((s) => text.endsWith(` ${s.id}`))!.video;
				expect(context).toEqual(video === 0 ? { videoTitle: 'title 0', videoDescription: 'about 0' } : { videoTitle: '', videoDescription: '' });
			}
			for (const d of result.decisions) expect(d.comment.authorHandle).toBe(d.comment.authorChannelId === 'a0' ? 'handle0' : null);
			for (const original of page) expect(original).not.toHaveProperty('authorHandle');
		}),
		{ numRuns: 150 }
	);
});

test('a failed or partial handle lookup is reported, protected handles are honored, and a deadline aborts', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('ok', 'partial', 'fails', 'deadline'), fc.constantFrom('viewer', 'someone-else'), async (lookup, holder) => {
			vi.clearAllMocks();
			await wipeTables(TABLES);
			await testDb().db.insert(channelAllowedHandles).values({ channelId: 'mine', handle: 'kept', createdAt: '2026-01-01T00:00:00.000Z' });
			mocks.detectJailbreak.mockResolvedValue({ flagged: false, confidence: 0 });
			mocks.scoreComment.mockResolvedValue(scored(0.99));
			mocks.resolveHandleChannelId.mockResolvedValue(holder);
			mocks.fetchAuthorHandles.mockImplementation(async () => {
				if (lookup === 'deadline') throw new DeadlineExceededError();
				if (lookup === 'fails') throw new Error('channels.list failed');
				return Object.assign(new Map<string, string>(), { skippedItems: lookup === 'partial' ? 1 : 0 });
			});
			const run = decideNewComments('mine', { comments: [comment()], nextPageToken: null, reachedCursor: true }, {
				accessToken: 'token', toneLevel: 0, protections: {}, openAiKey: 'sk-org', deadline: undefined, rescore: false, orgId: null, scanStamp: null, consumeCredits: true
			});
			if (lookup === 'deadline') return void (await expect(run).rejects.toBeInstanceOf(DeadlineExceededError));
			const result = await run;
			expect(result.handleLookupError).toBe(lookup !== 'ok');
			expect(result.protection.byChannelId).toEqual(new Map([[holder, 'kept']]));
			expect(result.decisions.map((d) => d.decidedBy)).toEqual([holder === 'viewer' ? 'allowlist' : 'ai']);
		}),
		{ numRuns: 100 }
	);
});
