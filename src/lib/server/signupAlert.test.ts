import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	send: vi.fn(),
	env: {} as Record<string, string | undefined>
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('nodemailer', async () => (await import('./testsmtp')).mailServer((mail, timeout) => mocks.send(mail, timeout)));

import { seedUser, setupTestDb, testDb, wipeTables } from './testdb';
import { SMTP_ENV, smtpError } from './testsmtp';
import { signupAlerts, users } from './db/schema';
import { DeadlineExceededError } from './http';
import type { ProtonMailMessage } from './protonMail';
import { buildSignupAlert, enqueueSignupAlert, MAX_RETRY_DELAY_MS, retryDelayMs, sendDueSignupAlert } from './signupAlert';

const TABLES = ['signup_alerts', 'users'];
setupTestDb(TABLES);

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const HOST = 'moderaty.com';
const MINUTE = 60_000;

function configure(deployment: string | undefined, appUrl: string | undefined) {
	Object.assign(mocks.env, SMTP_ENV, { MODERATY_DEPLOYMENT: deployment, APP_URL: appUrl });
}

const HOSTED = 'official-hosted';
const APP_URL = `https://${HOST}`;

const rows = () => testDb().db.select().from(signupAlerts).orderBy(signupAlerts.userId).all();

/** What a reader of the HTML part sees. */
const visible = (html: string) =>
	html
		.replaceAll('<br>', '\n')
		.replace(/<\/?p>/g, '')
		.replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => ({ lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' })[name as string]!);

test('the retry delay doubles from one minute and never passes six hours', () => {
	expect(MAX_RETRY_DELAY_MS).toBe(6 * 60 * MINUTE);
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 200 }), fc.boolean(), (failures, permanent) => {
			const delay = retryDelayMs(failures, permanent);
			expect(delay).toBe(permanent ? MAX_RETRY_DELAY_MS : Math.min(MINUTE * 2 ** (failures - 1), MAX_RETRY_DELAY_MS));
		})
	);
});

test('the alert goes to the contact inbox, says the same in both parts, and has one id per deployment and account', () => {
	const input = fc.record({ userId: fc.string(), signedUpAt: fc.string(), host: fc.domain() });
	fc.assert(
		fc.property(input, input, (one, two) => {
			const mail = buildSignupAlert(one);
			expect(mail.toEmail).toBe('contact@moderaty.com');
			expect(mail.replyTo).toBeUndefined();
			for (const value of Object.values(one)) expect(mail.textPart).toContain(value);
			expect(mail.htmlPart.replace(/<\/?p>|<br>/g, '')).not.toContain('<');
			expect(visible(mail.htmlPart)).toBe(mail.textPart);
			expect(mail.messageId).toMatch(/^<moderaty-signup-[a-f0-9]{64}@moderaty\.com>$/);
			const idWith = (changed: Partial<typeof one>) => buildSignupAlert({ ...one, ...changed }).messageId;
			expect(idWith({ userId: two.userId }) === mail.messageId).toBe(one.userId === two.userId);
			expect(idWith({ host: two.host }) === mail.messageId).toBe(one.host === two.host);
			expect(idWith({ signedUpAt: two.signedUpAt })).toBe(mail.messageId);
		})
	);
});

test('only the hosted deployment queues an alert, once per account, and only it sends', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom('official-hosted', 'self-hosted', undefined),
			fc.constantFrom('self-hosted', undefined),
			fc.integer({ min: 1, max: 3 }),
			async (deployment, later, times) => {
				await wipeTables(TABLES);
				configure(deployment, APP_URL);
				await seedUser('user');
				for (let i = 0; i < times; i++) await enqueueSignupAlert(testDb().db, 'user');
				expect(await rows()).toHaveLength(deployment === 'official-hosted' ? 1 : 0);

				// Even a row that is already there stays unsent elsewhere.
				configure(later, APP_URL);
				mocks.send.mockReset();
				expect(await sendDueSignupAlert(Date.now() + 5_000)).toEqual({ sent: 0, errors: 0 });
				expect(mocks.send).not.toHaveBeenCalled();
			}
		)
	);
});

type Result = 'sent' | 'refused' | 'misconfigured' | 'rejected' | 'deadline' | 'stolen' | 'no address';

test('each run sends the oldest due alert and records exactly what happened to it', async () => {
	const tick = fc.record({
		advance: fc.constantFrom(0, 1_000, MINUTE - 1, MINUTE, 2 * MINUTE, MAX_RETRY_DELAY_MS),
		result: fc.constantFrom<Result>('sent', 'refused', 'misconfigured', 'rejected', 'deadline', 'stolen', 'no address'),
		budget: fc.constantFrom(-1, 0, 5_000)
	});
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 3 }),
			fc.array(tick, { maxLength: 8 }),
			async (ages, ticks) => {
				await wipeTables(TABLES);
				configure(HOSTED, APP_URL);
				vi.useFakeTimers({ toFake: ['Date'] });
				let now = Date.now();
				vi.setSystemTime(now);
				const model = ages.map((age, i) => ({
					userId: `user-${i}`,
					createdAt: `2026-01-0${i + 1}T00:00:00.000Z`,
					dueAt: (now - age * 1_000) as number | null,
					claim: false,
					attempts: 0,
					sent: false
				}));
				for (const user of model) {
					await seedUser(user.userId);
					await testDb().db.update(users).set({ createdAt: user.createdAt }).where(eq(users.id, user.userId));
					await enqueueSignupAlert(testDb().db, user.userId);
					await testDb()
						.db.update(signupAlerts)
						.set({ dueAt: new Date(user.dueAt!).toISOString() })
						.where(eq(signupAlerts.userId, user.userId));
				}
				const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
				vi.spyOn(console, 'info').mockImplementation(() => {});

				for (const { advance, result, budget } of ticks) {
					now += advance;
					vi.setSystemTime(now);
					configure(HOSTED, result === 'no address' ? undefined : APP_URL);
					logged.mockClear();
					const due = model
						.filter((user) => !user.sent && user.dueAt! <= now)
						.sort((a, b) => a.dueAt! - b.dueAt! || a.userId.localeCompare(b.userId))[0];
					const mails: [ProtonMailMessage, number][] = [];
					mocks.send.mockReset();
					// A transport without its token fails before it reaches the server.
					if (result === 'misconfigured') mocks.env.PROTON_SMTP_TOKEN = undefined;
					mocks.send.mockImplementation(async (mail: ProtonMailMessage, timeout: number) => {
						mails.push([mail, timeout]);
						if (result === 'refused') throw new Error('550 secret-reply for someone@example.com');
						if (result === 'rejected') throw smtpError('permanent/rejected', 'secret-reply');
						if (result === 'deadline') throw new DeadlineExceededError();
						if (result === 'stolen') {
							await testDb().db.update(signupAlerts).set({ claim: 'newer' }).where(eq(signupAlerts.userId, due.userId));
						}
					});

					const counts = await sendDueSignupAlert(now + budget);

					const attempted = budget > 0 && due !== undefined;
					expect(mails).toEqual(
						attempted && result !== 'no address' && result !== 'misconfigured'
							? [[buildSignupAlert({ userId: due.userId, signedUpAt: due.createdAt, host: HOST }), budget]]
							: []
					);
					const succeeded = attempted && result === 'sent';
					const failed = attempted && !['sent', 'deadline'].includes(result);
					expect(counts).toEqual({ sent: succeeded ? 1 : 0, errors: failed ? 1 : 0 });
					if (attempted) {
						if (succeeded) Object.assign(due, { sent: true, dueAt: null, claim: false });
						else if (result === 'deadline') Object.assign(due, { dueAt: now + MINUTE, claim: false });
						// A worker that lost its claim leaves the row to the one that holds it.
						else if (result === 'stolen') Object.assign(due, { dueAt: now + MINUTE, claim: true });
						else {
							due.attempts++;
							due.claim = false;
							due.dueAt = now + retryDelayMs(due.attempts, result === 'rejected');
						}
					}
					const said = JSON.stringify(logged.mock.calls);
					expect(logged.mock.calls.length > 0).toBe(failed);
					expect(said).not.toContain('secret-reply');
					expect(said.includes('PROTON_SMTP_TOKEN is not configured')).toBe(failed && result === 'misconfigured');
					expect(said.includes('APP_URL is not configured')).toBe(failed && result === 'no address');
					expect(said.includes('claim was lost')).toBe(failed && result === 'stolen');
					if (failed) expect(said).toContain(due.userId);
					expect(await rows()).toMatchObject(
						model.map((user) => ({
							userId: user.userId,
							dueAt: user.dueAt === null ? null : new Date(user.dueAt).toISOString(),
							claim: user.claim ? 'newer' : null,
							attempts: user.attempts,
							sentAt: user.sent ? expect.any(String) : null
						}))
					);
				}
			}
		),
		{ numRuns: 200 }
	);
});

test('runs that overlap send one alert once', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (runs) => {
			await wipeTables(TABLES);
			configure(HOSTED, APP_URL);
			await seedUser('user');
			await enqueueSignupAlert(testDb().db, 'user');
			mocks.send.mockReset();
			mocks.send.mockResolvedValue(undefined);

			const counts = await Promise.all(Array.from({ length: runs }, () => sendDueSignupAlert(Date.now() + 5_000)));

			expect(mocks.send).toHaveBeenCalledTimes(1);
			expect(counts.reduce((sum, run) => sum + run.sent, 0)).toBe(1);
			expect(counts.every((run) => run.errors === 0)).toBe(true);
			expect(await rows()).toMatchObject([{ claim: null, sentAt: expect.any(String) }]);
		}),
		{ numRuns: 100 }
	);
});
