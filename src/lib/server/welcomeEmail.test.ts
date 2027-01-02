import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, send: vi.fn(), connect: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('nodemailer', async () => (await import('./testsmtp')).mailServer((mail, timeout) => mocks.send(mail, timeout), () => mocks.connect()));

import { setupTestDb, testDb, wipeTables } from './testdb';
import './testarbitraries';
import { expectInformativeLogs } from './testlogs';
import { localArb, markupArb, visibleText } from './testmail';
import { readAsExchange, SMTP_ENV, smtpError, type Exchange } from './testsmtp';
import { closedKindArb, HOSTED, isOpen, iso, kindArb, paceCampaign, seedAccounts, SWITCHED_OFF, WELCOME_TABLES, welcomes } from './testwelcome';
import { channels, memberships, organizations, users, welcomeCampaigns, welcomeEmails } from './db/schema';
import { deleteUserRecords } from './deletion';
import { DeadlineExceededError } from './http';
import { ProtonMailSubmissionError, type ProtonMailMessage } from './protonMail';
import { recordWelcomeFailure } from './welcomeDeliveryOutcome';
import { deliverWelcome, enqueueWelcome } from './welcomeEmail';
import { buildWelcomeEmail, welcomeAppOrigin, type WelcomeTeam } from './welcomeEmailTemplate';

setupTestDb(WELCOME_TABLES);

const START = Date.UTC(2030, 0, 1);
const MINUTE = 60_000;
const BUDGET = 10_000;
const SECRET = 'private provider reply';
const ACCEPTED = '<accepted@moderaty.com>';

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START);
	Object.assign(mocks.env, HOSTED, SMTP_ENV);
	mocks.send.mockReset().mockResolvedValue({ messageId: ACCEPTED });
	mocks.connect.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const rowOf = async (id: string) => (await welcomes()).get(id);
const change = (id: string, values: Partial<typeof welcomeEmails.$inferInsert>) => testDb().db.update(welcomeEmails).set(values).where(eq(welcomeEmails.userId, id));
const pace = async () => (await testDb().db.select().from(welcomeCampaigns).get())?.nextAttemptAt;

/** Fresh accounts, each signed up with a welcome queued. */
async function signUp(...ids: string[]) {
	await wipeTables(WELCOME_TABLES);
	vi.setSystemTime(START);
	await seedAccounts(ids.map((id) => ({ id, kind: 'no record' })));
	for (const id of ids) expect(await enqueueWelcome(testDb().db, id, 'signup')).toBe(true);
}

// ---------------------------------------------------------------------------
// Queueing
// ---------------------------------------------------------------------------

/** Asking for these accounts records why they get no welcome. */
const REFUSED: Record<string, string> = { unreachable: 'invalid_recipient', 'self-hosted': 'non_hosted_cohort' };

test('only an account not yet welcomed is queued, once, and only for good if its sign-up is', async () => {
	await fc.assert(
		fc.asyncProperty(kindArb, fc.constantFrom('signup', 'historical_unknown', 'never_sent'), fc.boolean(), fc.constantFrom('official-hosted', 'self-hosted', undefined), async (kind, source, commits, deployment) => {
			await wipeTables(WELCOME_TABLES);
			mocks.env.MODERATY_DEPLOYMENT = deployment;
			await seedAccounts([{ id: 'one', kind }]);
			const before = await rowOf('one');
			const queues = deployment === 'official-hosted' && isOpen(kind);
			const signup = testDb().db.transaction(async (tx) => {
				expect(await enqueueWelcome(tx, 'one', source)).toBe(queues);
				expect(await enqueueWelcome(tx, 'one', source)).toBe(false);
				if (!commits) throw new Error('rolled back');
			});
			if (commits) await signup;
			else await expect(signup).rejects.toThrow('rolled back');

			const after = await rowOf('one');
			if (queues && commits) {
				expect(after).toMatchObject({
					state: 'queued', cohort: 'official-hosted', attempts: 0, queuedAt: iso(START), nextRetryAt: iso(START), suppressionReason: null,
					source: before?.source ?? source, messageId: before?.messageId ?? expect.stringMatching(/^<moderaty-welcome-[a-f0-9]{48}@moderaty\.com>$/)
				});
			} else if (kind in REFUSED && commits && deployment === 'official-hosted') expect(after).toMatchObject({ state: 'suppressed', suppressionReason: REFUSED[kind], nextRetryAt: null, queuedAt: null });
			else expect(after).toEqual(before);
			expect(mocks.send).not.toHaveBeenCalled();
		})
	);
});

const labelArb = fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,10}[a-z0-9])?$/).filter((label) => !label.startsWith('xn--') && label.slice(2, 4) !== '--');
const deliverableArb = fc
	.tuple(localArb, fc.array(fc.oneof(labelArb, fc.constantFrom('xn--e1afmkfd', 'a'.repeat(63))), { minLength: 1, maxLength: 2 }), fc.oneof(fc.stringMatching(/^[a-z]{2,8}$/), fc.constantFrom('xn--p1ai', 'COM')))
	.map(([local, labels, tld]) => `${local}@${[...labels, tld].join('.')}`);
const undeliverableArb = fc.oneof(
	deliverableArb.chain((email) => {
		const [local, domain] = email.split('@');
		return fc.constantFrom(
			...['-bad', 'bad-', 'a'.repeat(64), 'xn--a', 'xn--', '', 'bücher', 'un_der', 'a b', 'a,b', 'a\r\nb'].map((label) => `${local}@${label}.${domain}`),
			...['123', 'c', 'xn--a', 'a'.repeat(64), ''].map((tld) => `${local}@${domain}.${tld}`),
			`${local}@accounts.google.com`, `${local}@Accounts.Google.com`, `${local}@localhost`, local, `${local},x@${domain}`, `${email}@${domain}`, `@${domain}`, `${local}@`, `${'a'.repeat(254)}@${domain}`
		);
	}),
	fc.constant('')
);

test('a welcome goes only to an address mail can reach, as it stands when it is sent', async () => {
	await fc.assert(
		fc.asyncProperty(fc.oneof(deliverableArb.map((email) => ({ email, ok: true })), undeliverableArb.map((email) => ({ email, ok: false }))), async ({ email, ok }) => {
			// Once at sign-up, and again after a change of address.
			await wipeTables(WELCOME_TABLES);
			await seedAccounts([{ id: 'one', kind: 'no record' }]);
			await testDb().db.update(users).set({ email });
			expect(await enqueueWelcome(testDb().db, 'one', 'signup')).toBe(ok);
			expect(await rowOf('one')).toMatchObject(ok ? { state: 'queued', suppressionReason: null } : { state: 'suppressed', suppressionReason: 'invalid_recipient' });

			await signUp('one');
			await testDb().db.update(users).set({ email });
			mocks.send.mockClear();
			expect(await deliverWelcome('one', START + BUDGET)).toBe(ok ? 'accepted' : 'suppressed');
			expect(mocks.send.mock.calls.map(([mail]) => mail.toEmail)).toEqual(ok ? [email] : []);
			if (!ok) expect(await rowOf('one')).toMatchObject({ state: 'suppressed', suppressionReason: 'invalid_recipient', attempts: 0, nextRetryAt: null, claimToken: null, leaseExpiresAt: null });
		}),
		{ numRuns: 200 }
	);
});

test('an account that may no longer be welcomed is passed over at the last moment, and the reason is kept', async () => {
	const turn = fc.constantFrom(
		{ account: { googleSub: 'deleted:one' }, reason: 'deleted_account' },
		{ account: { email: '[deleted]' }, reason: 'deleted_account' },
		{ welcome: { cohort: 'self-hosted' }, reason: 'non_hosted_cohort' },
		{ welcome: { state: 'suppressed', suppressionReason: 'operator' }, reason: null },
		{ welcome: { suppressionReason: 'operator' }, reason: null },
		{ welcome: { acceptedAt: iso(START) }, reason: null }
	);
	await fc.assert(
		fc.asyncProperty(turn, async (now: { account?: object; welcome?: object; reason: string | null }) => {
			await signUp('one');
			if (now.account) await testDb().db.update(users).set(now.account);
			if (now.welcome) await change('one', now.welcome);
			const before = await rowOf('one');
			expect(await deliverWelcome('one', START + BUDGET)).toBe(now.reason ? 'suppressed' : 'deferred');
			expect(mocks.send).not.toHaveBeenCalled();
			if (now.reason) expect(await rowOf('one')).toMatchObject({ state: 'suppressed', suppressionReason: now.reason, attempts: 0, nextRetryAt: null, claimToken: null, leaseExpiresAt: null });
			else expect(await rowOf('one')).toEqual(before);
		}),
		{ numRuns: 100 }
	);
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

const OUTAGES = ['authentication', 'tls', 'dns', 'sender_rejected'];
type Result = { kind: 'accepted' | 'transient' | 'rejected' | 'unknown' | 'outage' | 'unconfigured' | 'too late'; category: string; error?: () => Error };
const exchanged = (kind: Result['kind'], exchange: Exchange): Result => ({ kind, category: readAsExchange(exchange)[1], error: () => smtpError(exchange, SECRET) });
const resultArb = fc.oneof(
	fc.constant<Result>({ kind: 'accepted', category: '' }),
	{ weight: 3, arbitrary: fc.constantFrom<Exchange>('retryable/throttled', 'retryable/recipient_rejected', 'retryable/smtp').map((exchange) => exchanged('transient', exchange)) },
	// Only a failure that is sure not to have sent anything pauses the campaign.
	{ weight: 2, arbitrary: fc.constantFrom(...OUTAGES.map((category) => `retryable/${category}` as Exchange)).map((exchange) => exchanged('outage', exchange)) },
	fc.constant<Result>({ kind: 'unconfigured', category: 'configuration' }),
	fc.constantFrom<Exchange>('permanent/rejected', 'permanent/recipient_rejected').map((exchange) => exchanged('rejected', exchange)),
	fc.constantFrom<Exchange>('unknown/timeout', 'unknown/smtp').map((exchange) => exchanged('unknown', exchange)),
	// The time ran out while the server still had the mail.
	fc.constant<Result>({ kind: 'unknown', category: 'unconfirmed_submission', error: () => new DeadlineExceededError() }),
	fc.constant<Result>({ kind: 'too late', category: 'deadline_before_submission' })
);
const stepArb = fc.record({
	advance: fc.constantFrom(0, MINUTE - 1, MINUTE, 2 * MINUTE, 15 * MINUTE, 60 * MINUTE, 60 * MINUTE),
	who: fc.constantFrom('one', 'one', 'two'),
	result: resultArb,
	budget: fc.constantFrom(-1, 0, BUDGET, BUDGET, BUDGET),
	/** An operator suppresses the account while its mail is on the way. */
	interrupted: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
	settings: fc.oneof({ weight: 12, arbitrary: fc.constant({}) }, fc.constantFrom(...SWITCHED_OFF))
});

test('each account gets one welcome: sure failures are retried with growing pauses, doubtful ones never, and outages cost nobody a try', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 14 }), fc.integer({ min: 0, max: 4 }), async (steps, tries) => {
			Object.assign(mocks.env, HOSTED);
			await signUp('one', 'two');
			await change('one', { attempts: tries, lastAttemptAt: tries ? iso(START - 1) : null, state: tries ? 'retryable_failure' : 'queued' });
			const model = new Map([...(await welcomes())].map(([id, row]) => [id, { ...row }]));
			let now = START;
			let resumes = START;
			for (const { advance, who, result, budget, interrupted, settings } of steps) {
				now += advance;
				vi.setSystemTime(now);
				Object.assign(mocks.env, HOSTED, settings);
				vi.mocked(console.error).mockClear();
				const row = model.get(who)!;
				const ready = Object.keys(settings).length === 0 && budget > 0 && ['queued', 'retryable_failure'].includes(row.state) && Date.parse(row.nextRetryAt!) <= now && resumes <= now;
				const mails: [ProtonMailMessage, number][] = [];
				mocks.env.PROTON_SMTP_TOKEN = result.kind === 'unconfigured' ? undefined : SMTP_ENV.PROTON_SMTP_TOKEN;
				// A connection that takes the whole budget leaves no time to hand the mail over.
				mocks.connect.mockReset().mockImplementation(() => {
					if (result.kind === 'too late') vi.setSystemTime(now + budget);
				});
				mocks.send.mockReset().mockImplementation(async (mail: ProtonMailMessage, timeout: number) => {
					mails.push([mail, timeout]);
					// The try is on record, and the campaign is held for a minute, before anything leaves.
					expect(await rowOf(who)).toMatchObject({ state: 'in_flight', attempts: row.attempts + 1, lastAttemptAt: iso(now), lastError: null, acceptedAt: null, claimToken: expect.stringMatching(/^[a-f0-9]{32}$/), leaseExpiresAt: iso(now + MINUTE) });
					expect(await pace()).toBe(iso(now + MINUTE));
					if (interrupted) await change(who, { state: 'suppressed', suppressionReason: 'operator', claimToken: null, leaseExpiresAt: null, nextRetryAt: null });
					if (result.error) throw result.error();
					return { messageId: ACCEPTED };
				});

				const delivery = deliverWelcome(who, now + budget);
				// Only a mail that reaches the server can be taken over on the way.
				const submitted = ready && result.kind !== 'unconfigured' && result.kind !== 'too late';
				const lost = submitted && interrupted;
				const paused = result.kind === 'outage' || result.kind === 'unconfigured';
				if (lost && result.kind === 'accepted') await expect(delivery).rejects.toThrow(/could not be persisted/);
				else expect(await delivery).toBe(!ready || lost || result.kind === 'too late' ? 'deferred' : { accepted: 'accepted', unknown: 'ambiguous', transient: 'failed', rejected: 'failed', outage: 'failed', unconfigured: 'failed' }[result.kind]);

				expect(mails).toEqual(submitted ? [[buildWelcomeEmail({ email: `${who}@example.com`, displayName: who, messageId: row.messageId, appUrl: 'https://moderaty.com', teams: [] }), budget]] : []);
				if (ready) {
					// An outage pauses everyone, even if this account's own record was taken over meanwhile.
					resumes = now + (paused ? 15 : 1) * MINUTE;
					const tried = { attempts: row.attempts + 1, lastAttemptAt: iso(now), lastError: null as string | null };
					if (lost) Object.assign(row, tried, { state: 'suppressed', suppressionReason: 'operator', nextRetryAt: null });
					else if (result.kind === 'accepted') Object.assign(row, tried, { state: 'accepted', acceptedAt: iso(now), providerMessageId: ACCEPTED, nextRetryAt: null });
					else if (result.kind === 'unknown') Object.assign(row, tried, { state: 'ambiguous', lastError: result.category, nextRetryAt: null });
					else if (result.kind === 'rejected') Object.assign(row, tried, { state: 'permanent_failure', lastError: result.category, nextRetryAt: null });
					else if (result.kind === 'transient') {
						const last = tried.attempts === 5;
						Object.assign(row, tried, { state: last ? 'permanent_failure' : 'retryable_failure', lastError: last ? 'retry_exhausted' : result.category, nextRetryAt: last ? null : iso(now + [1, 2, 4, 8][row.attempts] * MINUTE) });
					} else Object.assign(row, { state: 'queued', lastError: result.category, nextRetryAt: iso(Date.now() + (paused ? 15 : 1) * MINUTE) });
				}
				expect(await welcomes()).toEqual(model);
				if (ready) expect(await pace()).toBe(iso(resumes));

				// The transport's own diagnostics aside, one line reports what became of the delivery.
				const logged = vi.mocked(console.error).mock.calls.filter(([line]) => !String(line).startsWith('proton mail'));
				const failed = ready && !lost && !['accepted', 'too late'].includes(result.kind);
				expect(logged).toHaveLength(failed ? 1 : 0);
				if (failed) expect(logged[0][1]).toEqual({ category: row.lastError, state: row.state });
				expectInformativeLogs(console.error);
				expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(SECRET);
			}
		}),
		{ numRuns: 300 }
	);
});

test('only a fault that surely sent nothing pauses the campaign', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('retryable', 'permanent', 'unknown'), fc.constantFrom(...OUTAGES, 'throttled', 'smtp'), async (outcome, category) => {
			await signUp('one');
			await paceCampaign(iso(START)!);
			await change('one', { state: 'in_flight', claimToken: 'mine', leaseExpiresAt: iso(START + MINUTE) });
			const outage = outcome === 'retryable' && OUTAGES.includes(category);
			await recordWelcomeFailure(eq(welcomeEmails.userId, 'one'), (await rowOf('one'))!, new ProtonMailSubmissionError(outcome, category, SECRET));
			expect(await pace()).toBe(iso(START + (outage ? 15 * MINUTE : 0)));
			expect((await rowOf('one'))!.state === 'queued').toBe(outage);
		}),
		{ numRuns: 100 }
	);
});

test('a longer pause already set for the campaign is not cut short by an outage', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 60 }), async (minutes) => {
			await signUp('one');
			mocks.send.mockImplementationOnce(async () => {
				await paceCampaign(iso(START + minutes * MINUTE)!);
				throw smtpError('retryable/authentication', SECRET);
			});
			expect(await deliverWelcome('one', START + BUDGET)).toBe('failed');
			expect(await pace()).toBe(iso(START + Math.max(15, minutes) * MINUTE));
		}),
		{ numRuns: 100 }
	);
});

test('however many deliveries overlap, one mail goes out a minute, even if its account is deleted on the way', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.constantFrom('one', 'two', 'three'), { minLength: 2, maxLength: 6 }), fc.boolean(), fc.boolean(), async (ids, outage, deleted) => {
			await signUp('one', 'two', 'three');
			mocks.send.mockReset().mockImplementation(async (mail: ProtonMailMessage) => {
				if (deleted) await deleteUserRecords(mail.toEmail.split('@')[0]);
				if (outage) throw smtpError('retryable/authentication', SECRET);
				return { messageId: ACCEPTED };
			});
			const results = await Promise.allSettled(ids.map((id) => deliverWelcome(id, START + BUDGET)));
			expect(mocks.send).toHaveBeenCalledTimes(1);
			expect(results.filter((result) => result.status === 'fulfilled' && result.value === 'deferred').length).toBeGreaterThanOrEqual(ids.length - 1);
			vi.setSystemTime(START + MINUTE - 1);
			for (const id of ['one', 'two', 'three']) expect(await deliverWelcome(id, START + 2 * MINUTE)).toBe('deferred');
			expect(mocks.send).toHaveBeenCalledTimes(1);
			const rows = await welcomes();
			expect(rows.size).toBe(deleted ? 2 : 3);
		}),
		{ numRuns: 100 }
	);
});

test('a deleted account loses its welcome record and never gets another', async () => {
	await fc.assert(
		fc.asyncProperty(closedKindArb, fc.constantFrom('signup', 'historical_unknown', 'never_sent'), async (kind, source) => {
			await wipeTables(WELCOME_TABLES);
			await seedAccounts([{ id: 'one', kind }]);
			await deleteUserRecords('one');
			expect(await rowOf('one')).toBeUndefined();
			expect(await enqueueWelcome(testDb().db, 'one', source)).toBe(false);
			expect(await deliverWelcome('one', START + BUDGET)).toBe('deferred');
			expect((await welcomes()).size).toBe(0);
			expect(mocks.send).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

test('an address the app cannot be opened at stops the send before the account is claimed', async () => {
	const secure = fc.domain().map((domain) => `https://${domain}`);
	const unusable = fc.oneof(
		fc.constantFrom(undefined, '', 'private-origin'),
		fc.tuple(secure, fc.constantFrom('/path', '?query=1', '#part')).map((parts) => parts.join('')),
		fc.domain().chain((domain) => fc.constantFrom(`http://${domain}`, `https://user@${domain}`, `https://:secret@${domain}`, `ftp://${domain}`))
	);
	await fc.assert(
		fc.asyncProperty(secure, fc.constantFrom('', '/'), unusable, async (origin, slash, bad) => {
			expect(welcomeAppOrigin(origin + slash)).toBe(origin);
			expect(() => welcomeAppOrigin(bad ?? '')).toThrow();
			await signUp('one');
			const before = await welcomes();
			mocks.env.APP_URL = bad;
			const failure = await deliverWelcome('one', START + BUDGET).catch((error: unknown) => error);
			expect(failure).toMatchObject({ category: 'configuration' });
			expect(await welcomes()).toEqual(before);
			expect(mocks.send).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

// ---------------------------------------------------------------------------
// What it says
// ---------------------------------------------------------------------------

const roleArb = fc.constantFrom<WelcomeTeam['role']>('owner', 'admin', 'member');
const teamsArb = fc.array(fc.record({ role: roleArb, channels: fc.array(fc.record({ active: fc.boolean(), previewUsed: fc.boolean() }), { maxLength: 2 }) }), { maxLength: 3 });
const base = { email: 'one@example.com', displayName: 'One', messageId: '<one@moderaty.com>', appUrl: 'https://moderaty.com' };

test('the advice fits the reader: who can connect a channel, and whether a free preview is left to use', () => {
	const advice = (teams: WelcomeTeam[]) => buildWelcomeEmail({ ...base, teams }).textPart;
	fc.assert(
		fc.property(teamsArb, (teams) => {
			const text = advice(teams);
			const connected = teams.flatMap((team) => team.channels);
			const mayConnect = teams.some((team) => team.role !== 'member');
			expect(text.includes('already connected')).toBe(connected.length > 0);
			expect(text.includes('connect your YouTube channel')).toBe(connected.length === 0 && mayConnect);
			expect(text.includes('To get a channel connected, ask')).toBe(connected.length === 0 && !mayConnect);

			const active = connected.filter((channel) => channel.active);
			const usable = connected.length === 0 || active.some((channel) => !channel.previewUsed);
			const used = connected.length > 0 && connected.every((channel) => channel.previewUsed);
			expect(text.includes('Try the free moderation dry run')).toBe(usable);
			expect(text.includes('preview has already been used on your connected channels')).toBe(used);
			expect(text.includes('active channels have already used')).toBe(!usable && !used && active.length > 0);
			expect(text.includes('channels are paused')).toBe(!usable && !used && active.length === 0);
		}),
		{ numRuns: 500 }
	);
});

test('both parts say the same, link to this deployment, and never let a name become markup or a new line', () => {
	const nameArb = fc.oneof(markupArb, fc.string(), fc.constantFrom('', ' \n ', 'x'.repeat(200)));
	fc.assert(
		fc.property(nameArb, fc.domain(), teamsArb, (displayName, domain, teams) => {
			const mail = buildWelcomeEmail({ ...base, displayName, appUrl: `https://${domain}`, teams });
			expect(mail).toMatchObject({ toEmail: base.email, messageId: base.messageId, replyTo: 'contact@moderaty.com', subject: expect.stringMatching(/\S/) });
			const shown = displayName.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 120) || 'there';
			expect(mail.textPart.split('\n')[0]).toBe(`Hi ${shown},`);
			expect(mail.htmlPart).toContain(`<p>Hi ${shown.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')},</p>`);
			const html = visibleText(mail.htmlPart);
			const steps = mail.textPart.split('\n').filter((line) => /^\d\. /.test(line));
			expect(steps.map((step) => step[0])).toEqual(steps.map((_, index) => String(index + 1)));
			for (const step of steps) expect(html).toContain(step.slice(3));
			for (const link of [`https://${domain}/dashboard`, `https://${domain}/login`, 'https://moderaty.com/contact']) {
				expect(mail.textPart).toContain(link);
				expect(mail.htmlPart).toContain(`href="${link}"`);
			}
		})
	);
});

test('the advice follows the teams and channels of the moment, and only the reader\'s own', async () => {
	const seenArb = fc.record({ role: roleArb, channels: fc.array(fc.record({ active: fc.boolean(), previewUsed: fc.boolean(), feedbackUsed: fc.boolean() }), { maxLength: 2 }) });
	await fc.assert(
		fc.asyncProperty(fc.array(seenArb, { maxLength: 3 }), fc.array(seenArb, { maxLength: 2 }), fc.boolean(), async (own, others, late) => {
			await signUp('one', 'two');
			const addTeams = async () => {
				for (const [index, { role, channels: owned, ...rest }] of [...own.map((team) => ({ ...team, userId: 'one' })), ...others.map((team) => ({ ...team, userId: 'two' }))].entries()) {
					const orgId = `org-${index}`;
					await testDb().db.insert(organizations).values({ id: orgId, name: 'Team' });
					await testDb().db.insert(memberships).values({ userId: rest.userId, orgId, role });
					for (const [at, channel] of owned.entries()) {
						await testDb().db.insert(channels).values({ id: `UC-${index}-${at}`, orgId, title: 'Channel', refreshTokenEnc: 'fixture', active: channel.active ? 1 : 0, moderationDryRunUsedAt: channel.previewUsed ? iso(START) : null, feedbackDryRunUsedAt: channel.feedbackUsed ? iso(START) : null });
					}
				}
			};
			// A team joined after the account was read still counts.
			const select = testDb().db.select.bind(testDb().db);
			let spy: { mockRestore(): void } | undefined;
			if (late) {
				let joined = false;
				spy = vi.spyOn(testDb().db, 'select').mockImplementation(((...fields: Parameters<typeof select>) => {
					const builder = select(...fields);
					const from = builder.from.bind(builder);
					builder.from = ((table: typeof users) => {
						const query = from(table);
						if (table !== users || joined) return query;
						joined = true;
						const get = query.get.bind(query);
						query.get = (async () => {
							const account = await get();
							await addTeams();
							return account;
						}) as typeof query.get;
						return query;
					}) as typeof builder.from;
					return builder;
				}) as unknown as typeof select);
			} else await addTeams();
			expect(await deliverWelcome('one', START + BUDGET)).toBe('accepted');
			spy?.mockRestore();
			expect(mocks.send.mock.calls.at(-1)![0].textPart).toBe(buildWelcomeEmail({ ...base, displayName: 'one', teams: own }).textPart);
		}),
		{ numRuns: 100 }
	);
});
