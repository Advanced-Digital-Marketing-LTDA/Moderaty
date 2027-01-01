import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channels, feedbackDigests, organizations } from '$lib/server/db/schema';
import { DeadlineExceededError } from '$lib/server/http';
import { PREVIEW_PENDING_STALE_MS } from '$lib/server/cronWorkload';
import { ChannelDeactivatedError } from '$lib/server/pipeline/enforcement';
import { encrypt } from '$lib/server/crypto';
import { expectInformativeLogs, loggedFields } from '$lib/server/testlogs';
import { channelRun, cronEvent, seedPendingFeedbackPreview, withTestTrigger } from '$lib/server/cronTestSupport';
import { idArb } from '$lib/server/testarbitraries';

// Everything a tick hands work to is mocked; the claim, the leases, the bookkeeping and the response are real.
const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	contact: vi.fn(), signup: vi.fn(), welcome: vi.fn(), consent: vi.fn(), handles: vi.fn(), autoTopup: vi.fn(),
	stripeDeletions: vi.fn(), googleRevocations: vi.fn(), stripeScrubs: vi.fn(), reversals: vi.fn(), zeroCredit: vi.fn(),
	runChannel: vi.fn(), replySweep: vi.fn(), refresh: vi.fn(), digest: vi.fn(), preview: vi.fn(), flush: vi.fn()
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/contactNotification', () => ({ retryContactNotifications: mocks.contact }));
vi.mock('$lib/server/signupAlert', () => ({ sendDueSignupAlert: mocks.signup }));
vi.mock('$lib/server/welcomeEmail', () => ({ sweepWelcomeEmails: mocks.welcome }));
vi.mock('$lib/server/deletion', () => ({ nullExpiredConsentEmails: mocks.consent, nullExpiredHandles: mocks.handles, retryStripeCustomerDeletions: mocks.stripeDeletions, retryGoogleRevocations: mocks.googleRevocations, retryStripeCustomerScrubs: mocks.stripeScrubs }));
vi.mock('$lib/server/billing/autotopup', () => ({ sweepAutoTopUp: mocks.autoTopup }));
vi.mock('$lib/server/billing/ledger', async (original) => ({ ...(await original<object>()), sweepStalePendingReversals: mocks.reversals }));
vi.mock('$lib/server/zeroCredits', () => ({ sweepZeroCreditAccounts: mocks.zeroCredit, ZERO_CREDIT_SWEEP_BATCH: 25 }));
vi.mock('$lib/server/pipeline', () => ({ runChannel: mocks.runChannel }));
vi.mock('$lib/server/pipeline/replySweep', () => ({ runReplySweep: mocks.replySweep }));
vi.mock('$lib/server/youtube', async (original) => ({ ...(await original<object>()), refreshAccessToken: mocks.refresh }));
vi.mock('$lib/server/feedbackDigest', () => ({ generateFeedbackDigest: mocks.digest, runFeedbackPreview: mocks.preview }));
vi.mock('$lib/server/quota', async (original) => ({ ...(await original<object>()), flushYoutubeUnits: mocks.flush }));

import { GET } from './+server';

const TABLES = ['cron_workload_state', 'feedback_digests', 'channels', 'organizations'];
setupTestDb(TABLES);

const START = Date.parse('2026-09-01T12:00:00.000Z');
const BUDGET = 20_000;
const SECRET = 'synthetic-cron-secret';
/** Text that must stay on the server: providers echo such details in their errors. */
const PRIVATE = 'private-detail';
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();

const SWEEPS = {
	contact: { operation: 'contact_notification', error: 'contactNotificationSweepError', counts: { contactNotificationsSent: 'sent', contactNotificationErrors: 'errors' } },
	signup: { operation: undefined, error: 'signupAlertSweepError', counts: { signupAlertsSent: 'sent', signupAlertErrors: 'errors' } },
	welcome: { operation: 'welcome_email', error: 'welcomeEmailSweepError', counts: { welcomeEmailCandidatesScanned: 'scanned', welcomeEmailsQueued: 'queued', welcomeEmailEnrollmentErrors: 'enrollmentErrors', welcomeEmailsAccepted: 'accepted', welcomeEmailErrors: 'errors', welcomeEmailAmbiguous: 'ambiguous', welcomeEmailSuppressed: 'suppressed' } },
	consent: { operation: 'consent_retention', error: 'sweepError', counts: { consentEmailsNulled: null } },
	handles: { operation: 'handle_retention', error: 'handleSweepError', counts: { auditHandlesNulled: 'auditLog', actionHandlesNulled: 'moderationActions' } },
	autoTopup: { operation: 'auto_topup', error: 'autoTopupSweepError', counts: { autoTopupsTriggered: null } },
	stripeDeletions: { operation: 'stripe_deletion', error: 'stripeDeletionSweepError', counts: { stripeCustomersDeleted: null } },
	googleRevocations: { operation: 'google_revocation', error: 'googleRevocationSweepError', counts: { googleGrantsRevoked: null } },
	stripeScrubs: { operation: 'stripe_scrub', error: 'stripeScrubSweepError', counts: { stripeCustomersScrubbed: null } },
	reversals: { operation: 'pending_reversal', error: 'pendingReversalSweepError', counts: { pendingReversalsDropped: null } },
	zeroCredit: { operation: 'zero_credit', error: 'zeroCreditSweepError', counts: { zeroCreditAccountsChecked: 'evaluated', zeroCreditWarningsSent: 'warned', zeroCreditAccountsDeleted: 'deleted', zeroCreditItemErrors: 'errors' } }
} as const;
type SweepName = keyof typeof SWEEPS;
const NAMES = Object.keys(SWEEPS) as SweepName[];
/** Work that was attempted and did not get through: the scheduler must hear about it. */
const UNDELIVERED = ['contactNotificationErrors', 'signupAlertErrors', 'welcomeEmailEnrollmentErrors', 'welcomeEmailErrors', 'welcomeEmailAmbiguous', 'zeroCreditItemErrors'];

const log = { info: vi.spyOn(console, 'info'), warn: vi.spyOn(console, 'warn'), error: vi.spyOn(console, 'error') };
const logged = () => JSON.stringify(Object.values(log).flatMap((spy) => spy.mock.calls));

/** A clean live deployment at `START`, with nothing to do and every collaborator succeeding. */
async function reset() {
	expectInformativeLogs(...Object.values(log));
	vi.setSystemTime(START);
	for (const spy of Object.values(log)) spy.mockReset().mockImplementation(() => {});
	for (const mock of Object.values(mocks)) if (vi.isMockFunction(mock)) mock.mockReset();
	for (const key of Object.keys(mocks.env)) delete mocks.env[key];
	Object.assign(mocks.env, { CRON_SECRET: SECRET, DRY_RUN: 'false', ENCRYPTION_KEY: 'synthetic-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' });
	mocks.runChannel.mockResolvedValue(channelRun());
	mocks.digest.mockResolvedValue({ status: 'skipped' });
	mocks.preview.mockResolvedValue({ commentsClassified: 0, commentsFailed: 0, pooled: 0, hasMore: false, findings: [] });
	await wipeTables(TABLES);
}
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'], now: START });
	await reset();
});
afterEach(() => {
	expectInformativeLogs(...Object.values(log));
	vi.useRealTimers();
});

const tick = () => GET(cronEvent({ authorization: `Bearer ${SECRET}` })) as Promise<Response>;
/** One authorized tick. Its private details stay out of the response and the logs, and the two agree on what failed. */
async function run(status = 200) {
	const response = await tick();
	const body = await response.json();
	expect(response.status).toBe(status);
	expect(JSON.stringify(body) + logged()).not.toContain(PRIVATE);
	expect(log.error.mock.calls.filter(([label]) => label === 'cron failure:').map(([, entry]) => JSON.parse(String(entry)))).toEqual(body.failureDiagnostics);
	for (const failure of body.failureDiagnostics) expect(failure.cronRunId).toBe(body.cronRunId);
	return body;
}
const reported = (body: { failureDiagnostics: { operation: string }[] }) => body.failureDiagnostics.map(({ operation }) => operation);

const seedChannel = (id: string, fields: Partial<typeof channels.$inferInsert> = {}) => testDb().db.insert(channels).values({ id, title: 'Channel', refreshTokenEnc: 'enc', ...fields });
const channel = async (id: string) => (await testDb().db.select().from(channels).where(eq(channels.id, id)).get())!;
const change = (id: string, fields: Partial<typeof channels.$inferInsert>) => testDb().db.update(channels).set(fields).where(eq(channels.id, id));
const previews = () => testDb().db.select().from(feedbackDigests).orderBy(asc(feedbackDigests.id));

test('only the configured secret starts a tick, as a bearer token or, with no header sent, as the query parameter', async () => {
	const wordArb = fc.stringMatching(/^[!-~]{1,12}$/);
	const offerArb = (secret: string) => fc.oneof(fc.constant(secret), wordArb, fc.nat({ max: secret.length - 1 }).map((at) => secret.slice(0, at) + (secret[at] === 'x' ? 'y' : 'x') + secret.slice(at + 1)), wordArb.map((tail) => secret + tail), fc.constant('é'.repeat(secret.length)));
	const caseArb = wordArb.chain((secret) => fc.record({
		secret: fc.constant(secret),
		query: fc.option(offerArb(secret), { nil: undefined }),
		header: fc.option(fc.record({ scheme: fc.constantFrom('Bearer ', 'Bearer ', 'Digest ', 'bearer ', ''), value: offerArb(secret).filter((value) => !value.includes('é')) }), { nil: undefined })
	}));
	await fc.assert(
		fc.asyncProperty(caseArb, async ({ secret, query, header }) => {
			await reset();
			mocks.env.CRON_SECRET = secret;
			const authorization = header && header.scheme + header.value;
			const allowed = header ? authorization === `Bearer ${secret}` : query === secret;
			const outcome = await Promise.resolve(GET(cronEvent({ query, authorization }))).catch((thrown: unknown) => thrown);
			if (allowed) {
				expect(await (outcome as Response).json()).toMatchObject({ ok: true, results: {} });
				expect(mocks.contact).toHaveBeenCalledTimes(1);
			} else {
				expect(outcome).toMatchObject({ status: 401, body: { message: 'bad secret' } });
				// Nothing runs, and the refusal says which kind of mistake the caller made.
				for (const mock of [...NAMES.map((name) => mocks[name]), mocks.runChannel, mocks.flush]) expect(mock).not.toHaveBeenCalled();
				const mistake = header ? (authorization!.startsWith('Bearer ') ? 'secret mismatch' : 'malformed Authorization header') : query === undefined ? 'no credentials' : 'secret mismatch';
				expect(log.warn.mock.calls).toEqual([[`cron: rejected request — ${mistake}`]]);
				expect(log.info.mock.calls.concat(log.error.mock.calls)).toEqual([]);
			}
		}),
		{ numRuns: 300 }
	);
});

test('a deployment without a secret, or with an unclear dry-run switch, refuses to run anything and says which setting is wrong', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(undefined, ''), fc.option(fc.oneof(fc.string(), fc.constantFrom('TRUE', 'yes', '1', '')).filter((value) => value !== 'true' && value !== 'false'), { nil: undefined }), async (secret, dryRun) => {
			for (const wrong of [{ name: 'CRON_SECRET', value: secret }, { name: 'DRY_RUN', value: dryRun }]) {
				await reset();
				await seedChannel('UC');
				mocks.env[wrong.name] = wrong.value;
				await expect(tick()).rejects.toMatchObject({ status: 500, body: { message: expect.stringContaining(wrong.name) } });
				for (const mock of [...NAMES.map((name) => mocks[name]), mocks.runChannel]) expect(mock).not.toHaveBeenCalled();
				expect(await channel('UC')).toMatchObject({ lastRunAt: null, leaseExpiresAt: null });
				if (wrong.name === 'CRON_SECRET') expect(log.error.mock.calls.flat().join()).toContain(wrong.name);
			}
		})
	);
});

const countArb = fc.constantFrom(0, 0, 1, 7, null, undefined);
const sweepArb = fc.record({ fails: fc.nat({ max: 5 }).map((n) => n === 0), counts: fc.array(countArb, { minLength: 7, maxLength: 7 }), takes: fc.oneof({ weight: 8, arbitrary: fc.nat({ max: 1500 }) }, { weight: 1, arbitrary: fc.nat({ max: 30_000 }) }) });
const sweepsArb = fc.record(Object.fromEntries(NAMES.map((name) => [name, sweepArb])) as Record<SweepName, typeof sweepArb>);

test('every maintenance sweep runs once inside the shared budget, reports its own counts or failure, and never stops the others or the channel run', async () => {
	await fc.assert(
		fc.asyncProperty(sweepsArb, async (sweeps) => {
			await reset();
			await seedChannel('UC');
			const startedAt: Partial<Record<SweepName, number>> = {};
			const expected: Record<string, unknown> = {};
			for (const name of NAMES) {
				const { fails, counts, takes } = sweeps[name];
				const fields = Object.entries(SWEEPS[name].counts);
				for (const [index, [output]] of fields.entries()) expected[output] = fails ? 0 : (counts[index] ?? 0);
				mocks[name].mockImplementation(async () => {
					startedAt[name] = Date.now();
					vi.setSystemTime(Date.now() + takes);
					if (fails) throw new Error(PRIVATE);
					return fields[0][1] === null ? counts[0] : { ...Object.fromEntries(fields.map(([, key], index) => [key, counts[index]])), extra: PRIVATE };
				});
			}

			const body = await run();

			expect(body).toMatchObject(expected);
			const failed = NAMES.filter((name) => sweeps[name].fails);
			for (const name of NAMES) {
				const { error, operation } = SWEEPS[name];
				if (!sweeps[name].fails) expect(body[error]).toBeNull();
				else expect(body[error]).toContain(`run=${body.cronRunId}`);
				if (sweeps[name].fails && operation) expect(body[error]).toContain(`operation=${operation} `);
			}
			expect(body.failureDiagnostics).toHaveLength(failed.length);
			expect(reported(body)).toEqual(expect.arrayContaining(failed.flatMap((name) => SWEEPS[name].operation ?? [])));
			expect(body.ok).toBe(failed.length === 0 && UNDELIVERED.every((field) => !expected[field]));

			// A waiting message goes out first, in a slice of its own; everything else shares the tick's deadline.
			const deadline = START + BUDGET;
			const within = (from: number, slice: number) => Math.min(deadline, from + slice);
			const args = (name: SweepName) => {
				expect(mocks[name]).toHaveBeenCalledTimes(1);
				return mocks[name].mock.calls[0];
			};
			expect(startedAt.contact).toBe(START);
			expect(args('contact')).toEqual([within(START, 5_000)]);
			expect(args('signup')).toEqual([within(START, 5_000)]);
			expect(args('welcome')).toEqual([within(startedAt.welcome!, 12_000)]);
			for (const name of ['consent', 'handles', 'reversals'] as const) args(name);
			for (const name of ['autoTopup', 'stripeDeletions', 'googleRevocations', 'stripeScrubs', 'zeroCredit'] as const) {
				const [limit, until] = args(name);
				expect(until).toBe(deadline);
				expect(limit).toBeGreaterThan(0);
				expect(limit).toBeLessThanOrEqual(25);
			}

			const elapsed = NAMES.reduce((sum, name) => sum + sweeps[name].takes, 0);
			const inTime = elapsed < BUDGET;
			expect(body.budgetExhausted ?? false).toBe(!inTime);
			expect(mocks.runChannel).toHaveBeenCalledTimes(inTime ? 1 : 0);
			expect((await channel('UC')).lastRunAt).toBe(inTime ? iso() : null);
			expect(log.info.mock.calls.flat()).toContain(`cron: sweeps finished in ${elapsed}ms`);
			if (!inTime) {
				expect(body.results).toEqual({});
				expect(log.error.mock.calls.flat().join()).toContain(`(${elapsed}ms)`);
			}
		}),
		{ numRuns: 200 }
	);
});

test('a dry run skips every sweep and the quota write, names each one, and still previews the channel', async () => {
	await fc.assert(
		fc.asyncProperty(idArb, async (id) => {
			await reset();
			mocks.env.DRY_RUN = 'true';
			await seedChannel(id);
			mocks.runChannel.mockResolvedValue(channelRun({ dryRun: true }));
			const body = await run();
			for (const name of NAMES) {
				expect(mocks[name]).not.toHaveBeenCalled();
				expect(body[SWEEPS[name].error]).toBeNull();
				for (const field of Object.keys(SWEEPS[name].counts)) expect(body[field]).toBe(0);
			}
			expect(new Set(log.info.mock.calls.flat().filter((line) => /^dry run: \S.* skipped$/.test(line))).size).toBe(NAMES.length);
			expect(mocks.flush).not.toHaveBeenCalled();
			expect(body).toMatchObject({ ok: true, dryRun: true, results: { [id]: { dryRun: true } } });
		})
	);
});

test('a failure a sweep reports and recovers from reaches the response without turning the tick red', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 25 }), fc.string(), async (triggered, detail) => {
			await reset();
			mocks.autoTopup.mockImplementation(async (_limit, _deadline, diagnostics) => {
				diagnostics.report('paused auto top-up recovery', new Error(`${PRIVATE} ${detail}`));
				return triggered;
			});
			const body = await run();
			expect(body).toMatchObject({ ok: true, autoTopupsTriggered: triggered, autoTopupSweepError: null });
			expect(reported(body)).toEqual(['auto_topup.paused_recovery']);
		})
	);
});

// What providers say, by what the channel's owner can do about it. A quota refusal often arrives as a 403.
const SAID = {
	quota: ['quota', 'rate limit', 'ratelimit', 'rate-limit', '429', 'too many', '403 quotaExceeded'],
	token: ['unauthorized', 'invalid_grant', 'invalid_token', '401', '403', 'oauth', 'refresh token', 'access token', 'credential'],
	scoring: ['openai', 'score', 'scoring', 'moderation failed', 'moderation returned', 'moderation response'],
	error: ['', 'database is locked', 'invalid page token', 'setModerationStatus failed: 500']
} as const;
const failureArb = fc.oneof(
	fc.constantFrom(...(Object.keys(SAID) as (keyof typeof SAID)[])).chain((category) =>
		fc.record({ said: fc.constantFrom(...SAID[category]), loud: fc.boolean(), bare: fc.boolean() }).map(({ said, loud, bare }) => {
			const message = `${PRIVATE} ${loud ? said.toUpperCase() : said} ${PRIVATE}`;
			return { category: category as string, cause: bare ? message : new Error(message) };
		})
	),
	fc.constant({ category: 'timeout', cause: new DeadlineExceededError() as unknown })
);
const rarely = fc.nat({ max: 4 }).map((n) => n === 0);
const resultArb = fc.record({ skipped: rarely, dryRun: rarely, partial: rarely, outOfCredits: rarely, unpaid: rarely, handleLookupError: rarely, stoppedReason: fc.constantFrom(undefined, undefined, undefined, 'deadline', 'deactivated'), fetched: fc.nat() });
const outcomeArb = fc.oneof({ weight: 2, arbitrary: resultArb.map((fields) => ({ result: channelRun(fields), failure: undefined })) }, { weight: 1, arbitrary: failureArb.map((failure) => ({ result: undefined, failure })) });
const textArb = fc.option(fc.stringMatching(/^[a-z0-9]{1,8}$/), { nil: null });
const beforeArb = fc.record({ owned: fc.boolean(), cursor: textArb, nextPageToken: textArb, ran: fc.option(fc.integer({ min: 1, max: 1e9 }), { nil: null }), health: fc.constantFrom({ lastRunStatus: null, lastRunError: null, lastSuccessAt: null }, { lastRunStatus: 'success', lastRunError: null, lastSuccessAt: '2026-08-01T00:00:00.000Z' }, { lastRunStatus: 'failed', lastRunError: 'quota', lastSuccessAt: '2026-08-01T00:00:00.000Z' }) });
// Ways the row can stop being this run's to write, each after the lease was taken.
const INTRUSIONS = {
	reconnected: () => ({ refreshTokenEnc: 'another grant' }),
	'moved to another owner': () => ({ userId: 'someone else' }),
	'claimed by a later tick': () => ({ leaseExpiresAt: iso(1e6), lastRunAt: iso(1), lastRunStatus: 'success', lastSuccessAt: iso(1), lastRunError: null })
};

test('a run is recorded as what it was: only a finished live check counts as healthy, and a row that is no longer this run\'s is left alone', async () => {
	await fc.assert(
		fc.asyncProperty(outcomeArb, beforeArb, fc.constantFrom(undefined, undefined, 'write refused' as const, ...(Object.keys(INTRUSIONS) as (keyof typeof INTRUSIONS)[])), fc.nat({ max: 5000 }), async ({ result, failure }, { owned: drawn, ran, health, ...resume }, intrusion, takes) => {
			// Only an owned row can move to another owner.
			const owned = drawn || intrusion === 'moved to another owner';
			await reset();
			if (owned) await testDb().db.insert(organizations).values({ id: 'org', name: 'Org', creditsRemaining: 5 });
			await seedChannel('UC', { ...health, ...resume, lastRunAt: ran === null ? null : iso(-ran), ...(owned ? { userId: 'owner', orgId: 'org' } : {}) });
			const seeded = await channel('UC');
			let during = seeded;
			mocks.runChannel.mockImplementation(async () => {
				expect((await channel('UC')).leaseExpiresAt).toBe(iso(10 * 60_000));
				vi.setSystemTime(START + takes);
				if (intrusion && intrusion !== 'write refused') await change('UC', INTRUSIONS[intrusion]());
				during = await channel('UC');
				if (failure) throw failure.cause;
				return result;
			});
			const status = failure ? 500 : 200;
			const refuse = `BEFORE UPDATE ON channels WHEN NEW.last_run_at IS NOT OLD.last_run_at BEGIN SELECT RAISE(ABORT, '${PRIVATE}'); END`;
			const body = intrusion === 'write refused' ? await withTestTrigger('refuse_health', refuse, () => run(status)) : await run(status);

			expect(mocks.runChannel.mock.calls).toEqual([['UC', { deadline: START + BUDGET, maxPages: 1 }]]);
			expect(body.ok).toBe(!failure);
			expect(body.results).toEqual({ UC: failure ? { error: failure.category } : JSON.parse(JSON.stringify(result)) });
			expect(mocks.digest).toHaveBeenCalledTimes(failure ? 0 : 1);
			expect(body.bookkeepingError ?? false).toBe(intrusion !== undefined);
			expect(reported(body)).toEqual([...(failure ? ['channel_run'] : []), ...(intrusion ? ['run_health_write'] : [])]);

			const problem = failure ? failure.category : result!.unpaid ? 'unpaid' : result!.outOfCredits ? 'credits' : result!.partial ? 'timeout' : result!.handleLookupError ? 'handles' : null;
			// A preview, a paused channel and a skipped one were never checked, so the last verdict stands.
			const unchecked = result && !result.unpaid && (result.dryRun || result.skipped || result.stoppedReason === 'deactivated');
			const verdict = unchecked ? {} : problem ? { lastRunStatus: 'failed', lastRunError: problem } : { lastRunStatus: 'success', lastRunError: null, lastSuccessAt: iso(-takes) };
			expect(await channel('UC')).toEqual(intrusion ? during : { ...seeded, lastRunAt: iso(-takes), leaseExpiresAt: null, ...verdict });
			expect(loggedFields(log.info)).toMatchObject({
				lastRunAt: seeded.lastRunAt ?? 'never', cursor: resume.cursor ?? 'none', resumingPage: String(resume.nextPageToken !== null), dryRunDrain: 'false',
				...(failure ? {} : { health: unchecked ? 'none' : problem ? `failed:${problem}` : 'success' })
			});
			if (!failure) expect(log.info.mock.calls.flat().join()).toContain(`channel UC finished in ${takes}ms`);
		}),
		{ numRuns: 300 }
	);
});

const BOUNDARY = '2026-05-01T00:00:00.000Z';
const drainArb = fc.oneof(
	fc.record({ kind: fc.constant('page' as const), windowComplete: fc.constantFrom<unknown>(true, true, false, false, null, 0, 1, 'true'), windowNextPageToken: fc.constantFrom('next', null, undefined) }),
	fc.record({ kind: fc.constant('throws' as const) })
);
const recheckArb = fc.oneof(
	fc.record({ kind: fc.constant('done' as const), status: fc.constantFrom('finished', 'advanced', 'skipped'), replyActionFailures: fc.constantFrom(undefined, 1) }),
	fc.record({ kind: fc.constantFrom('enforcement fails' as const, 'throws' as const, 'deactivated' as const) })
);
const SINCE = '2026-08-01T00:00:00.000Z';

test('after the live run come the reply recheck, one page of a waiting preview and the digest, and no failure among them touches the run\'s health or the others', async () => {
	const caseArb = fc.record({
		live: resultArb.map(channelRun), takes: fc.oneof(fc.nat({ max: BUDGET - 1 }), fc.constantFrom(BUDGET, BUDGET + 1)),
		replies: fc.constantFrom(null, SINCE, SINCE, SINCE), repliesAfter: fc.constantFrom('same', 'same', 'same', null, iso()), recheck: recheckArb,
		boundary: fc.constantFrom(null, BOUNDARY, BOUNDARY), page: fc.constantFrom(null, 'page'), drain: drainArb, replanted: rarely, digestFails: fc.boolean()
	});
	await fc.assert(
		fc.asyncProperty(caseArb, async ({ live, takes, replies, repliesAfter, recheck, boundary, page, drain, replanted, digestFails }) => {
			await reset();
			await seedChannel('UC', { refreshTokenEnc: encrypt('grant'), moderateRepliesSince: replies, dryRunBoundary: boundary, dryRunPageToken: boundary && page });
			const setting = repliesAfter === 'same' ? replies : repliesAfter;
			const order: string[] = [];
			const window = { ...channelRun(), ...(drain.kind === 'page' ? { windowComplete: drain.windowComplete, windowNextPageToken: drain.windowNextPageToken } : {}) };
			mocks.runChannel.mockImplementation(async (_id, options) => {
				order.push(options.forceDryRun ? 'preview page' : 'live');
				if (!options.forceDryRun) {
					vi.setSystemTime(START + takes);
					await change('UC', { moderateRepliesSince: setting });
					return live;
				}
				if (replanted) await change('UC', { dryRunBoundary: '2026-06-01T00:00:00.000Z', dryRunPageToken: 'fresh' });
				if (drain.kind === 'throws') throw new Error(PRIVATE);
				return window;
			});
			const swept = { status: recheck.kind === 'done' ? recheck.status : 'advanced', fetched: 3, ...(recheck.kind === 'done' ? { replyActionFailures: recheck.replyActionFailures } : {}) };
			mocks.refresh.mockResolvedValue('access');
			mocks.replySweep.mockImplementation(async (row, accessToken, deadline) => {
				order.push('recheck');
				expect(row).toEqual(await channel('UC'));
				expect(deadline).toBe(START + BUDGET);
				// The token is fetched only when the sweep asks for one.
				expect(mocks.refresh).not.toHaveBeenCalled();
				expect(await accessToken()).toBe('access');
				expect(mocks.refresh.mock.calls).toEqual([['grant', START + BUDGET]]);
				if (recheck.kind === 'throws') throw new Error(PRIVATE);
				if (recheck.kind === 'deactivated') throw new ChannelDeactivatedError(PRIVATE);
				return { ...swept, ...(recheck.kind === 'enforcement fails' ? { enforcementError: PRIVATE } : {}) };
			});
			mocks.digest.mockImplementation(async () => {
				order.push('digest');
				if (digestFails) throw new Error(PRIVATE);
				return { status: 'complete' };
			});

			const body = await run();

			const rechecked = setting !== null && !live.skipped && !live.dryRun && !live.partial && !live.outOfCredits && !live.unpaid;
			const digested = takes < BUDGET;
			expect(order).toEqual(['live', ...(rechecked ? ['recheck'] : []), ...(boundary ? ['preview page'] : []), ...(digested ? ['digest'] : [])]);
			const recheckFailed = rechecked && (recheck.kind === 'throws' || recheck.kind === 'enforcement fails');
			const drainFailed = boundary !== null && drain.kind === 'throws';
			expect(reported(body)).toEqual([...(recheckFailed ? ['reply_recheck'] : []), ...(drainFailed ? ['dry_run_window'] : []), ...(digested && digestFails ? ['feedback_digest'] : [])]);
			expect(body.ok).toBe(true);
			const { replySweep, replySweepError, ...result } = body.results.UC;
			expect(result).toEqual(JSON.parse(JSON.stringify(live)));
			expect(replySweep).toEqual(!rechecked || recheck.kind === 'throws' ? undefined : recheck.kind === 'deactivated' ? { status: 'partial', reason: 'deactivated' } : JSON.parse(JSON.stringify(swept)));
			expect(replySweepError).toEqual(recheckFailed ? expect.stringContaining('operation=reply_recheck') : undefined);
			if (rechecked && recheck.kind !== 'done') expect([...log.error.mock.calls, ...log.info.mock.calls].map(([line]) => line).filter((line) => /reply recheck .*channel UC\b/.test(line))).toHaveLength(1);
			expect(body.digest).toEqual(digested ? (digestFails ? { error: 'error' } : { status: 'complete' }) : undefined);

			if (boundary) expect(mocks.runChannel.mock.calls[1]).toEqual(['UC', { deadline: START + BUDGET, forceDryRun: true, window: { boundary, pageToken: page } }]);
			expect(body.dryRunWindow).toEqual(!boundary ? undefined : drainFailed ? { error: expect.stringContaining('operation=dry_run_window') } : JSON.parse(JSON.stringify(window)));
			if (boundary && !drainFailed) expect(log.info.mock.calls.flat().join()).toContain(`windowComplete=${window.windowComplete}`);
			// Only a clear answer moves the preview on, and never one that was started again meanwhile.
			const kept = { dryRunBoundary: boundary, dryRunPageToken: boundary && page };
			const moved = drain.kind === 'throws' || !boundary ? kept : drain.windowComplete === true ? { dryRunBoundary: null, dryRunPageToken: null } : drain.windowComplete === false ? { dryRunBoundary: boundary, dryRunPageToken: drain.windowNextPageToken ?? null } : kept;
			const row = await channel('UC');
			expect(row).toMatchObject(boundary && replanted ? { dryRunBoundary: '2026-06-01T00:00:00.000Z', dryRunPageToken: 'fresh' } : moved);
			expect(row).toMatchObject({ lastRunAt: iso(-takes), leaseExpiresAt: null });
			expect(row.lastRunError).not.toBe('error');
			expect(loggedFields(log.info).dryRunDrain).toBe(String(boundary !== null));
		}),
		{ numRuns: 300 }
	);
});

test('a channel deleted while it was being checked gets no reply recheck', async () => {
	await fc.assert(
		fc.asyncProperty(idArb, async (id) => {
			await reset();
			await seedChannel(id, { moderateRepliesSince: SINCE });
			mocks.runChannel.mockImplementation(async () => {
				await testDb().db.delete(channels);
				return channelRun();
			});
			expect(await run()).toMatchObject({ bookkeepingError: true });
			expect(mocks.replySweep).not.toHaveBeenCalled();
		})
	);
});

test('channels take turns: each gets one run per round, however many of the others keep failing', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), async (failing) => {
			await reset();
			for (const index of failing.keys()) await seedChannel(`UC${index}`, { dryRunBoundary: index % 2 ? BOUNDARY : null });
			mocks.runChannel.mockImplementation(async (id: string) => {
				if (failing[Number(id.slice(2))]) throw new Error('unavailable');
				return channelRun({ windowComplete: false, windowNextPageToken: 'next' });
			});
			const rounds = [1, 2].map(() => [] as string[]);
			for (const round of rounds) {
				for (const _ of failing) {
					vi.setSystemTime(Date.now() + 60_000);
					round.push(...Object.keys((await (await tick()).json()).results));
				}
			}
			for (const round of rounds) expect(round.toSorted()).toEqual(failing.map((_, index) => `UC${index}`));
		}),
		{ numRuns: 100 }
	);
});

const dead = { attemptedAge: PREVIEW_PENDING_STALE_MS + 1 };

test('a waiting preview takes the whole tick, returns counts without any comment text, and stays resumable when time runs out', async () => {
	const caseArb = fc.record({
		counts: fc.record({ commentsClassified: fc.nat(), commentsFailed: fc.nat(), pooled: fc.nat(), hasMore: fc.boolean() }), degraded: fc.boolean(),
		ending: fc.constantFrom('done', 'done', 'timeout', 'error'), stale: fc.nat({ max: 3 }), owned: fc.boolean(), releaseFails: rarely
	});
	await fc.assert(
		fc.asyncProperty(caseArb, async ({ counts, degraded, ending, stale, owned, releaseFails }) => {
			await reset();
			if (owned) await testDb().db.insert(organizations).values({ id: 'org', name: 'Org', creditsRemaining: 5 });
			await seedChannel('UC', owned ? { userId: 'owner', orgId: 'org' } : {});
			for (let index = 0; index < stale; index++) await seedPendingFeedbackPreview('gone', dead);
			const id = await seedPendingFeedbackPreview('UC', { boundary: BOUNDARY });
			mocks.preview.mockImplementation(async () => {
				if (ending !== 'done') throw ending === 'timeout' ? new DeadlineExceededError() : new Error(PRIVATE);
				return { ...counts, ...(degraded ? { clusteringDegraded: true } : {}), findings: [{ summary: PRIVATE }] };
			});
			const refuse = `BEFORE UPDATE ON channels WHEN NEW.lease_expires_at IS NULL BEGIN SELECT RAISE(ABORT, '${PRIVATE}'); END`;
			const body = releaseFails ? await withTestTrigger('refuse_release', refuse, run) : await run();

			const lease = iso(10 * 60_000);
			expect(mocks.preview.mock.calls).toEqual([['UC', id, { boundary: BOUNDARY, deadline: START + BUDGET, claim: { orgId: owned ? 'org' : null, refreshTokenEnc: 'enc', leaseExpiresAt: lease } }]]);
			expect(mocks.runChannel).not.toHaveBeenCalled();
			expect(body).toMatchObject({ ok: true, results: {} });
			expect(body.feedbackPreview).toEqual({ ...(ending === 'done' ? { ...counts, ...(degraded ? { clusteringDegraded: true } : {}) } : { error: ending }), ...(stale ? { staleFailed: stale } : {}) });
			expect(body.bookkeepingError ?? false).toBe(releaseFails);
			expect(reported(body)).toEqual([...(ending === 'done' ? [] : ['feedback_preview']), ...(releaseFails ? ['lease_release'] : [])]);
			// A lease that could not be given back expires by itself; the channel keeps its place in the rotation.
			expect(await channel('UC')).toMatchObject({ leaseExpiresAt: releaseFails ? lease : null, lastRunAt: null, lastRunStatus: null });
			expect((await previews()).at(-1)).toMatchObject({ id, status: 'dry-run-pending', attemptedAt: iso() });
			if (ending === 'done') expect(log.info.mock.calls.flat()).toEqual(expect.arrayContaining([expect.stringContaining('feedback preview'), id, 'UC', counts.commentsClassified]));
		})
	);
});

const PLACES = {
	free: {}, 'lease ran out': { leaseExpiresAt: -1 }, leased: { leaseExpiresAt: 0 }, paused: { active: 0 }, 'paused while leased': { active: 0, leaseExpiresAt: 60_000 }, deleted: undefined
} as const;
type Place = keyof typeof PLACES;
const waitingArb = fc.record({ place: fc.constantFrom(...(Object.keys(PLACES) as Place[])), attempted: fc.constantFrom(null, 0, PREVIEW_PENDING_STALE_MS, PREVIEW_PENDING_STALE_MS + 1), status: fc.constantFrom('dry-run-pending', 'dry-run-pending', 'dry-run-pending', 'dry-run', 'complete') });

test('previews that can no longer finish are closed, oldest first and 25 a tick, but never under a live lease and never for waiting long', async () => {
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.array(waitingArb, { maxLength: 8 }), fc.array(waitingArb, { minLength: 50, maxLength: 70 })), async (rows) => {
			await reset();
			for (const [place, fields] of Object.entries(PLACES)) {
				if (fields) await seedChannel(place, { ...fields, leaseExpiresAt: 'leaseExpiresAt' in fields ? iso(fields.leaseExpiresAt) : null });
			}
			if (rows.length) await testDb().db.insert(feedbackDigests).values(rows.map(({ place, attempted, status }, index) => ({ id: index + 1, channelId: place, windowStart: BOUNDARY, windowEnd: iso(-1e9), status, attemptedAt: attempted === null ? null : iso(-attempted) })));
			const before = await previews();

			const body = await run();

			const unreachable = (place: Place) => place === 'paused' || place === 'deleted';
			const abandoned = ({ place, attempted }: (typeof rows)[number]) => unreachable(place) || (!place.includes('leased') && attempted !== null && attempted > PREVIEW_PENDING_STALE_MS);
			const closed = rows.flatMap((row, index) => (row.status === 'dry-run-pending' && abandoned(row) ? [index + 1] : [])).slice(0, 25);
			const claimed = mocks.preview.mock.calls.map(([, id]) => id);
			expect(await previews()).toEqual(before.map((row) => (closed.includes(row.id) ? { ...row, status: 'dry-run-failed', error: 'preview-timeout' } : claimed.includes(row.id) ? { ...row, attemptedAt: row.attemptedAt ?? iso() } : row)));
			expect(body.feedbackPreview?.staleFailed ?? 0).toBe(closed.length);
			expect(body.ok).toBe(true);
			const notices = log.error.mock.calls.map(([line]) => String(line));
			expect(notices).toHaveLength(closed.length);
			for (const id of closed) expect(notices.some((line) => line.includes(`preview ${id} `) && line.includes(rows[id - 1].place))).toBe(true);
		})
	);
});

test('a cleanup that fails turns the tick red but the channel is still checked', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z0-9]{1,8}$/), async (suffix) => {
			await reset();
			const id = `UC${suffix}`;
			await seedChannel(id);
			await seedPendingFeedbackPreview('gone', dead);
			const refuse = `BEFORE UPDATE ON feedback_digests BEGIN SELECT RAISE(ABORT, '${PRIVATE}'); END`;
			const body = await withTestTrigger('refuse_cleanup', refuse, run);
			expect(body).toMatchObject({ ok: false, feedbackPreviewSweepError: true, results: { [id]: channelRun() } });
			expect(reported(body)).toEqual(['preview_cleanup']);
		})
	);
});

test('a tick that gets no work, loses it, or claims it too late starts nothing and leaves every channel as it was', async () => {
	const idle = async (status = 200) => {
		const body = await run(status);
		expect(body.results).toEqual({});
		expect(mocks.runChannel).not.toHaveBeenCalled();
		expect(mocks.preview).not.toHaveBeenCalled();
		return body;
	};
	const kindArb = fc.constantFrom('live' as const, 'preview' as const);
	// The budget can run out before the claim's first write, or only once it is committed.
	const endingArb = fc.constantFrom('lost' as const, 'failed' as const, 'before' as const, 'after' as const, 'after, and the lease is stuck' as const);
	await fc.assert(
		fc.asyncProperty(kindArb, endingArb, async (kind, ending) => {
			await reset();
			expect(await idle()).toMatchObject({ ok: true });
			const nothing = log.info.mock.calls.flat().at(-1);

			await reset();
			await seedChannel('UC');
			if (kind === 'preview') await seedPendingFeedbackPreview('UC');
			const before = await channel('UC');
			if (ending === 'lost') {
				const lost = await withTestTrigger('lose_claim', 'BEFORE UPDATE ON channels BEGIN SELECT RAISE(IGNORE); END', idle);
				expect(lost).toMatchObject({ ok: true, claimed: false });
				expect(log.info.mock.calls.flat().at(-1)).toMatch(/\bUC\b/);
				expect(log.info.mock.calls.flat()).not.toContain(nothing);
				expect(await channel('UC')).toEqual(before);
			} else if (ending === 'failed') {
				const failed = await withTestTrigger('fail_claim', `BEFORE UPDATE ON channels BEGIN SELECT RAISE(ABORT, '${PRIVATE}'); END`, () => idle(500));
				expect(failed).toMatchObject({ ok: false, schedulerError: true });
				expect(reported(failed)).toEqual(['workload_claim']);
				expect(await channel('UC')).toEqual(before);
			} else {
				const database = testDb().db;
				const original = database.transaction.bind(database);
				const transaction = vi.spyOn(database, 'transaction').mockImplementation((async (...args: Parameters<typeof original>) => {
					if (ending === 'before') vi.setSystemTime(START + BUDGET);
					const claim = await original(...args);
					vi.setSystemTime(START + BUDGET);
					return claim;
				}) as typeof database.transaction);
				const stuck = ending.endsWith('stuck');
				const refuse = `BEFORE UPDATE ON channels WHEN NEW.lease_expires_at IS NULL BEGIN SELECT RAISE(ABORT, '${PRIVATE}'); END`;
				const late = await (stuck ? withTestTrigger('refuse_release', refuse, idle) : idle()).finally(() => transaction.mockRestore());
				expect(late).toMatchObject({ budgetExhausted: true });
				expect(late.bookkeepingError ?? false).toBe(stuck);
				expect(reported(late)).toEqual(stuck ? ['lease_release'] : []);
				expect(log.error).toHaveBeenCalled();
				expect({ ...(await channel('UC')), leaseExpiresAt: null }).toEqual(before);
				if (!stuck) expect((await channel('UC')).leaseExpiresAt).toBeNull();
			}
		})
	);
}, 180_000);

test('a live tick writes its YouTube quota use exactly once, however it ends, and a failed write is reported without touching the run\'s health', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('idle' as const, 'checked' as const, 'failed' as const, 'refused' as const), fc.boolean(), async (ending, flushFails) => {
			await reset();
			if (ending !== 'idle') await seedChannel('UC');
			if (ending === 'failed') mocks.runChannel.mockRejectedValue(new Error(PRIVATE));
			if (ending === 'refused') mocks.env.DRY_RUN = 'maybe';
			if (flushFails) mocks.flush.mockRejectedValue(new Error(PRIVATE));
			if (ending === 'refused') await expect(tick()).rejects.toMatchObject({ status: 500 });
			else {
				const body = await run(ending === 'failed' ? 500 : 200);
				expect(body.quotaFlushError).toEqual(flushFails ? expect.stringContaining('operation=quota_flush') : undefined);
				expect(reported(body).includes('quota_flush')).toBe(flushFails);
				if (ending === 'checked') expect(await channel('UC')).toMatchObject({ lastRunStatus: 'success', lastRunError: null });
			}
			expect(mocks.flush.mock.calls).toEqual([[testDb().db]]);
		})
	);
});
