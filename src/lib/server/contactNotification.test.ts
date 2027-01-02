import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, send: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('nodemailer', async () => (await import('./testsmtp')).mailServer((mail, timeout) => mocks.send(mail, timeout)));

import { setupTestDb, testDb, wipeTables } from './testdb';
import './testarbitraries';
import { SMTP_ENV } from './testsmtp';
import { expectInformativeLogs } from './testlogs';
import { contactInputArb, markupArb, visibleText } from './testmail';
import { contactSubmissions } from './db/schema';
import { DeadlineExceededError } from './http';
import type { ProtonMailMessage } from './protonMail';
import { createOrReusePendingSubmission, verifyContactToken } from './contact';
import { buildContactNotification, deliverContactNotification, retryContactNotifications } from './contactNotification';

const TABLES = ['contact_submissions'];
setupTestDb(TABLES);

const START = Date.UTC(2030, 0, 1);
const MINUTE = 60_000;
const SECRET = 'provider reply naming someone';

const stored = () => testDb().db.select().from(contactSubmissions).orderBy(contactSubmissions.id).all();
const change = (id: number, values: Partial<typeof contactSubmissions.$inferInsert>) => testDb().db.update(contactSubmissions).set(values).where(eq(contactSubmissions.id, id));

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START);
	Object.assign(mocks.env, SMTP_ENV);
	mocks.send.mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test('the notice goes to the contact inbox, answers go to the sender, and both parts say the same with no live markup', () => {
	const token = fc.stringMatching(/^[a-f0-9]{64}$/);
	const requestArb = fc.record({
		// The id is escaped too, even if something other than a number reaches it.
		id: fc.oneof(fc.nat(), markupArb.map((id) => id as unknown as number)),
		verificationToken: token,
		name: markupArb,
		email: fc.emailAddress(),
		message: fc.option(markupArb, { freq: 3 })
	});
	fc.assert(
		fc.property(requestArb, requestArb, (request, other) => {
			const mail = buildContactNotification(request);
			expect(mail).toMatchObject({ toEmail: 'contact@moderaty.com', replyTo: request.email, subject: expect.stringMatching(/\S/) });
			for (const value of [String(request.id), request.name, request.email, request.message ?? 'No message']) expect(mail.textPart).toContain(value);
			expect(visibleText(mail.htmlPart)).toBe(mail.textPart);
			expect(mail.htmlPart.replace(/<\/?p>|<br>/g, '')).not.toMatch(/[<>\n]/);

			// One message id per request, whatever its row number, and never the link's secret.
			expect(mail.messageId).toMatch(/^<moderaty-contact-[a-f0-9]{64}@moderaty\.com>$/);
			expect(mail.messageId).not.toContain(request.verificationToken);
			expect(buildContactNotification({ ...other, verificationToken: request.verificationToken }).messageId).toBe(mail.messageId);
			expect(buildContactNotification({ ...request, verificationToken: other.verificationToken }).messageId === mail.messageId).toBe(request.verificationToken === other.verificationToken);
		})
	);
});

type Outcome = 'sent' | 'refused' | 'misconfigured' | 'deadline' | 'stolen';

const stepArb = fc.record({
	advance: fc.constantFrom(0, 1, MINUTE - 1, MINUTE, 2 * MINUTE),
	/** The cron run, a click on one request's link, or a direct delivery of it. */
	by: fc.constantFrom<'cron' | 'click' | 'direct'>('cron', 'cron', 'click', 'direct'),
	who: fc.nat({ max: 2 }),
	outcome: fc.constantFrom<Outcome>('sent', 'refused', 'misconfigured', 'deadline', 'stolen'),
	budget: fc.constantFrom(-1, 0, 5_000)
});
/** `historical` requests were confirmed before notices were tracked, `crashed` ones were claimed by a worker that died. */
const requestArb = fc.record({ state: fc.constantFrom('waiting', 'queued', 'crashed', 'historical'), age: fc.integer({ min: -MINUTE, max: 3 }), input: contactInputArb });

test('each confirmed request is announced once: the oldest due first, failures a minute later, and nothing else ever', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(requestArb, { minLength: 1, maxLength: 3 }), fc.array(stepArb, { minLength: 1, maxLength: 8 }), async (requests, steps) => {
			await wipeTables(TABLES);
			let now = START;
			vi.setSystemTime(now);
			const model: { id: number; token: string; verified: boolean; dueAt: number | null; claim: string | null; sentAt: number | null }[] = [];
			for (const [index, { state, age, input }] of requests.entries()) {
				const { id, verificationToken } = await createOrReusePendingSubmission({ ...input, email: `fan${index}@example.com` });
				const tracked = state === 'queued' || state === 'crashed';
				const dueAt = tracked ? now - age : null;
				if (state !== 'waiting') await change(id, { status: 'verified', notificationDueAt: dueAt === null ? null : new Date(dueAt).toISOString(), notificationClaim: state === 'crashed' ? 'crashed' : null });
				model.push({ id, token: verificationToken, verified: state !== 'waiting', dueAt, claim: state === 'crashed' ? 'crashed' : null, sentAt: null });
			}

			for (const { advance, by, who, outcome, budget } of steps) {
				now += advance;
				vi.setSystemTime(now);
				for (const spy of [console.error, console.info]) vi.mocked(spy).mockClear();
				const isDue = (request: (typeof model)[number]) => request.verified && request.sentAt === null && request.dueAt !== null && request.dueAt <= now;
				const clicked = model[who % model.length];
				const fresh = by === 'click' && !clicked.verified;
				if (fresh) Object.assign(clicked, { verified: true, dueAt: now });
				const candidate = by === 'cron' ? model.filter(isDue).sort((a, b) => a.dueAt! - b.dueAt! || a.id - b.id)[0] : clicked;
				const target = candidate && isDue(candidate) && (by === 'click' || budget > 0) ? candidate : undefined;

				const mails: [ProtonMailMessage, number][] = [];
				// A transport without its token fails before it reaches the server.
				mocks.env.PROTON_SMTP_TOKEN = outcome === 'misconfigured' ? undefined : SMTP_ENV.PROTON_SMTP_TOKEN;
				mocks.send.mockReset();
				mocks.send.mockImplementation(async (mail: ProtonMailMessage, timeout: number) => {
					mails.push([mail, timeout]);
					// The request is already stored as claimed, with its retry queued, before anything is sent.
					const row = (await stored()).find(({ id }) => id === target?.id);
					expect(row).toMatchObject({ status: 'verified', notificationSentAt: null, notificationClaim: expect.stringMatching(/^[a-f0-9]{32}$/), notificationDueAt: new Date(now + MINUTE).toISOString() });
					if (outcome === 'refused') throw new Error(SECRET);
					if (outcome === 'deadline') throw new DeadlineExceededError();
					if (outcome === 'stolen') await change(target!.id, { notificationClaim: 'newer' });
				});

				const failed = target !== undefined && ['refused', 'misconfigured', 'stolen'].includes(outcome);
				const delivered = target !== undefined && outcome === 'sent';
				const row = (await stored()).find(({ id }) => id === target?.id)!;
				if (by === 'cron') {
					expect(await retryContactNotifications(now + budget)).toEqual({ sent: delivered ? 1 : 0, errors: failed ? 1 : 0 });
				} else if (by === 'direct') {
					const delivery = deliverContactNotification(clicked.id, now + budget);
					if (failed) await expect(delivery).rejects.toMatchObject({ message: 'Contact notification delivery failed; retry queued.' });
					else expect(await delivery).toBe(delivered ? 'sent' : 'deferred');
				} else {
					const owed = clicked.dueAt !== null && !delivered;
					expect(await verifyContactToken(clicked.token)).toMatchObject({ status: owed ? 'delivery_pending' : fresh ? 'verified' : 'already_verified' });
				}
				// The connection gets the time the caller has left, ten seconds at most.
				expect(mails).toEqual(target && outcome !== 'misconfigured' ? [[buildContactNotification(row), by === 'click' ? 10_000 : Math.min(10_000, budget)]] : []);

				if (target) {
					if (delivered) Object.assign(target, { sentAt: now, dueAt: null, claim: null });
					// A worker that lost its claim leaves the request to the one that holds it.
					else Object.assign(target, { dueAt: now + MINUTE, claim: outcome === 'stolen' ? 'newer' : null });
				}
				const said = JSON.stringify(vi.mocked(console.error).mock.calls);
				expect(vi.mocked(console.error).mock.calls.length > 0).toBe(failed);
				expect(vi.mocked(console.info).mock.calls).toHaveLength(target && outcome === 'deadline' ? 1 : 0);
				expectInformativeLogs(console.error, console.info);
				if (failed) expect(said).toContain(`"id":${target!.id}`);
				expect(said).not.toContain(SECRET);
				expect(said.includes('PROTON_SMTP_TOKEN is not configured')).toBe(failed && outcome === 'misconfigured');
				const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
				expect(await stored()).toMatchObject(
					model.map(({ id, verified, dueAt, claim, sentAt }) => ({ id, status: verified ? 'verified' : 'pending', notificationDueAt: iso(dueAt), notificationClaim: claim, notificationSentAt: iso(sentAt) }))
				);
			}
		}),
		{ numRuns: 300 }
	);
});

test('clicks and cron runs that overlap send one notice', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), contactInputArb, async (others, input) => {
			await wipeTables(TABLES);
			const { verificationToken } = await createOrReusePendingSubmission({ ...input, email: 'ann@example.com' });
			let release = () => {};
			const held = new Promise<void>((resolve) => (release = resolve));
			let begin = () => {};
			const started = new Promise<void>((resolve) => (begin = resolve));
			mocks.send.mockReset();
			mocks.send.mockImplementation(async () => {
				begin();
				await held;
			});
			const first = verifyContactToken(verificationToken);
			await started;
			for (const click of others) {
				if (click) expect(await verifyContactToken(verificationToken)).toMatchObject({ status: 'delivery_pending' });
				else expect(await retryContactNotifications(START + 1_000)).toEqual({ sent: 0, errors: 0 });
			}
			release();
			expect(await first).toMatchObject({ status: 'verified' });
			expect(await verifyContactToken(verificationToken)).toMatchObject({ status: 'already_verified' });
			expect(mocks.send).toHaveBeenCalledTimes(1);
		}),
		{ numRuns: 100 }
	);
});

test('the notice carries the details as they stand when the request is confirmed', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(contactInputArb, { minLength: 1, maxLength: 3 }), async (edits) => {
			await wipeTables(TABLES);
			mocks.send.mockReset();
			let token = '';
			for (const input of edits) ({ verificationToken: token } = await createOrReusePendingSubmission({ ...input, email: 'ann@example.com' }));
			expect(mocks.send).not.toHaveBeenCalled();
			await verifyContactToken(token);
			const [{ id }] = await stored();
			const { name, message } = edits.at(-1)!;
			expect(mocks.send.mock.calls).toEqual([[buildContactNotification({ id, verificationToken: token, email: 'ann@example.com', name, message }), 10_000]]);
		}),
		{ numRuns: 100 }
	);
});
