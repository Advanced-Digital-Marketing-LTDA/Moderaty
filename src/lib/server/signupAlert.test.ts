import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const mocks = vi.hoisted(() => ({
	send: vi.fn(),
	env: { MODERATY_DEPLOYMENT: 'official-hosted', APP_URL: 'https://moderaty.com' } as Record<string, string | undefined>
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('./protonMail', async (importOriginal) => ({
	...(await importOriginal<typeof import('./protonMail')>()),
	sendProtonMailEmail: mocks.send
}));

import { seedUser, setupTestDb, testDb } from './testdb';
import { signupAlerts, users } from './db/schema';
import { DeadlineExceededError } from './http';
import { ProtonMailConfigurationError, ProtonMailSubmissionError } from './protonMail';
import { buildSignupAlert, enqueueSignupAlert, MAX_RETRY_DELAY_MS, retryDelayMs, sendDueSignupAlert } from './signupAlert';

setupTestDb(['signup_alerts', 'users']);
const SIGNED_UP_AT = '2026-12-07T23:50:13.000Z';
const budget = () => Date.now() + 5_000;
const alertRow = (userId: string) => testDb().db.select().from(signupAlerts).where(eq(signupAlerts.userId, userId)).get();

async function queuedUser(id = 'user-1'): Promise<string> {
	await seedUser(id);
	await testDb().db.update(users).set({ createdAt: SIGNED_UP_AT }).where(eq(users.id, id));
	await enqueueSignupAlert(testDb().db, id);
	return id;
}

beforeEach(() => {
	mocks.send.mockReset();
	mocks.send.mockResolvedValue({ messageId: '<accepted@example.com>' });
	mocks.env.MODERATY_DEPLOYMENT = 'official-hosted';
	mocks.env.APP_URL = 'https://moderaty.com';
});
afterEach(() => vi.restoreAllMocks());

describe('signup alert message', () => {
	test('carries only the account id, sign-up time, method and host, to the fixed contact inbox', () => {
		const mail = buildSignupAlert({ userId: 'abc123', signedUpAt: SIGNED_UP_AT, host: 'moderaty.com' });
		expect(mail).toMatchObject({ toEmail: 'contact@moderaty.com', subject: 'New sign-up — Moderaty', messageId: expect.stringMatching(/^<moderaty-signup-[a-f0-9]{64}@moderaty\.com>$/) });
		expect(mail.replyTo).toBeUndefined();
		expect(mail.textPart).toBe([
			'A new account signed up for Moderaty.',
			'',
			'Account id: abc123',
			`Signed up: ${SIGNED_UP_AT} (UTC)`,
			'Sign-in method: Google',
			'Deployment: moderaty.com'
		].join('\n'));
		expect(mail.htmlPart).toBe(`<p>A new account signed up for Moderaty.<br><br>Account id: abc123<br>Signed up: ${SIGNED_UP_AT} (UTC)<br>Sign-in method: Google<br>Deployment: moderaty.com</p>`);
	});
	test('escapes HTML and gives each deployment its own Message-ID for the same id', () => {
		const prod = buildSignupAlert({ userId: '<b>&', signedUpAt: SIGNED_UP_AT, host: 'moderaty.com' });
		const dev = buildSignupAlert({ userId: '<b>&', signedUpAt: SIGNED_UP_AT, host: 'dev.moderaty.com' });
		expect(prod.htmlPart).toContain('Account id: &lt;b&gt;&amp;');
		expect(prod.htmlPart).not.toContain('<b>');
		expect(prod.messageId).not.toBe(dev.messageId);
		expect(prod.messageId).toBe(buildSignupAlert({ userId: '<b>&', signedUpAt: 'other', host: 'moderaty.com' }).messageId);
	});
});

describe('signup alert queue and delivery', () => {
	test('enqueue is idempotent per user and does nothing on self-hosted deployments', async () => {
		const id = await queuedUser();
		await enqueueSignupAlert(testDb().db, id);
		expect(await testDb().db.select().from(signupAlerts)).toHaveLength(1);
		mocks.env.MODERATY_DEPLOYMENT = 'self-hosted';
		await seedUser('user-2');
		await enqueueSignupAlert(testDb().db, 'user-2');
		expect(await alertRow('user-2')).toBeUndefined();
	});
	test('cron sends one due alert with the stored sign-up time and marks it sent exactly once', async () => {
		const id = await queuedUser();
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 1, errors: 0 });
		expect(mocks.send).toHaveBeenCalledTimes(1);
		const [mail, deadline] = mocks.send.mock.calls[0];
		expect(mail.textPart).toContain(`Account id: ${id}`);
		expect(mail.textPart).toContain(`Signed up: ${SIGNED_UP_AT} (UTC)`);
		expect(mail.textPart).toContain('Deployment: moderaty.com');
		expect(mail.textPart).not.toContain('@example.com');
		expect(typeof deadline).toBe('number');
		expect(await alertRow(id)).toMatchObject({ sentAt: expect.any(String), dueAt: null, claim: null });
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 0 });
		expect(mocks.send).toHaveBeenCalledTimes(1);
	});
	test('sends at most one alert per invocation, oldest due first', async () => {
		await queuedUser('user-a');
		await queuedUser('user-b');
		await testDb().db.update(signupAlerts).set({ dueAt: '2000-01-01T00:00:00.000Z' }).where(eq(signupAlerts.userId, 'user-b'));
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 1, errors: 0 });
		expect(mocks.send.mock.calls[0][0].textPart).toContain('Account id: user-b');
		expect(await alertRow('user-a')).toMatchObject({ sentAt: null });
	});
	test('an SMTP failure counts an error, logs loudly and keeps the alert queued for a later retry', async () => {
		const id = await queuedUser();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.send.mockRejectedValueOnce(new Error('550 provider echoed someone@example.com'));
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 1 });
		expect(log).toHaveBeenCalledWith('[signup-alert] retry remains queued:', 'delivery failed', { userId: id, failures: 1, permanent: false });
		const stored = await alertRow(id);
		expect(stored).toMatchObject({ sentAt: null, claim: null });
		expect(Date.parse(stored!.dueAt!)).toBeGreaterThan(Date.now() + 50_000);
		// Not due yet: no hammering of a failed provider.
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 0 });
		await testDb().db.update(signupAlerts).set({ dueAt: new Date(Date.now() - 1).toISOString() }).where(eq(signupAlerts.userId, id));
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 1, errors: 0 });
		expect(mocks.send).toHaveBeenCalledTimes(2);
	});
	test('a configuration error logs its fixed diagnosis and stays queued', async () => {
		const id = await queuedUser();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.send.mockRejectedValueOnce(new ProtonMailConfigurationError('PROTON_SMTP_TOKEN is not configured'));
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 1 });
		expect(log).toHaveBeenCalledWith('[signup-alert] retry remains queued:', 'PROTON_SMTP_TOKEN is not configured', { userId: id, failures: 1, permanent: false });
		expect(await alertRow(id)).toMatchObject({ sentAt: null });
	});
	test('a missing APP_URL fails loudly before SMTP and stays queued', async () => {
		const id = await queuedUser();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.env.APP_URL = undefined;
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 1 });
		expect(mocks.send).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledWith('[signup-alert] retry remains queued:', 'APP_URL is not configured', { userId: id, failures: 1, permanent: false });
		expect(await alertRow(id)).toMatchObject({ sentAt: null, claim: null });
	});
	test('the shared deadline defers without an error and keeps the alert queued', async () => {
		const id = await queuedUser();
		vi.spyOn(console, 'info').mockImplementation(() => {});
		mocks.send.mockRejectedValueOnce(new DeadlineExceededError());
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 0 });
		expect(await alertRow(id)).toMatchObject({ sentAt: null, claim: null });
		expect(await sendDueSignupAlert(Date.now() - 1)).toEqual({ sent: 0, errors: 0 });
	});
	test('self-hosted deployments never send, even with a queued row', async () => {
		await queuedUser();
		mocks.env.MODERATY_DEPLOYMENT = 'self-hosted';
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 0 });
		expect(mocks.send).not.toHaveBeenCalled();
	});
	test('an alert claimed by another worker is not sent twice', async () => {
		const id = await queuedUser();
		const gate = Promise.withResolvers<void>();
		const inFlight = Promise.withResolvers<void>();
		mocks.send.mockImplementationOnce(() => {
			inFlight.resolve();
			return gate.promise.then(() => ({ messageId: '<accepted@example.com>' }));
		});
		const first = sendDueSignupAlert(budget());
		await inFlight.promise;
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 0 });
		gate.resolve();
		expect(await first).toEqual({ sent: 1, errors: 0 });
		expect(mocks.send).toHaveBeenCalledTimes(1);
		expect(await alertRow(id)).toMatchObject({ sentAt: expect.any(String) });
	});
	test('a worker whose claim was taken over never records the send', async () => {
		const id = await queuedUser();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.send.mockImplementationOnce(async () => {
			await testDb().db.update(signupAlerts).set({ claim: 'newer-worker' }).where(eq(signupAlerts.userId, id));
			return { messageId: '<accepted@example.com>' };
		});
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 1 });
		expect(log).toHaveBeenCalledWith('[signup-alert] retry remains queued:', 'signup alert delivery claim was lost', { userId: id, failures: 1, permanent: false });
		expect(await alertRow(id)).toMatchObject({ sentAt: null, claim: 'newer-worker' });
	});
	test('repeated failures back off exponentially up to the cap and count every attempt', async () => {
		const id = await queuedUser();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.send.mockRejectedValue(new Error('SMTP unavailable'));
		const delays: number[] = [];
		for (let attempt = 1; attempt <= 3; attempt++) {
			const before = Date.now();
			expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 1 });
			const stored = await alertRow(id);
			expect(stored).toMatchObject({ attempts: attempt, sentAt: null, claim: null });
			delays.push(Date.parse(stored!.dueAt!) - before);
			await testDb().db.update(signupAlerts).set({ dueAt: new Date(Date.now() - 1).toISOString() }).where(eq(signupAlerts.userId, id));
		}
		expect(delays[0]).toBeGreaterThanOrEqual(60_000);
		expect(delays[0]).toBeLessThan(61_000);
		expect(delays[1]).toBeGreaterThanOrEqual(120_000);
		expect(delays[1]).toBeLessThan(121_000);
		expect(delays[2]).toBeGreaterThanOrEqual(240_000);
		expect(delays[2]).toBeLessThan(241_000);
	});
	test('a permanent provider rejection waits the maximum delay and stays queued', async () => {
		const id = await queuedUser();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		mocks.send.mockRejectedValueOnce(new ProtonMailSubmissionError('permanent', 'rejected', 'e-mail could not be sent (provider rejected the request)'));
		const before = Date.now();
		expect(await sendDueSignupAlert(budget())).toEqual({ sent: 0, errors: 1 });
		const stored = await alertRow(id);
		expect(stored).toMatchObject({ attempts: 1, sentAt: null });
		expect(Date.parse(stored!.dueAt!) - before).toBeGreaterThanOrEqual(MAX_RETRY_DELAY_MS);
		expect(log).toHaveBeenCalledWith('[signup-alert] retry remains queued:', 'delivery failed', { userId: id, failures: 1, permanent: true });
	});
	test('a deadline deferral does not count as a failed attempt', async () => {
		const id = await queuedUser();
		vi.spyOn(console, 'info').mockImplementation(() => {});
		mocks.send.mockRejectedValueOnce(new DeadlineExceededError());
		await sendDueSignupAlert(budget());
		expect(await alertRow(id)).toMatchObject({ attempts: 0 });
	});
	test('retry delay doubles from one minute and is capped at six hours', () => {
		expect(MAX_RETRY_DELAY_MS).toBe(21_600_000);
		expect([1, 2, 3, 9, 10, 40].map((n) => retryDelayMs(n, false))).toEqual([60_000, 120_000, 240_000, 15_360_000, 21_600_000, 21_600_000]);
		expect(retryDelayMs(1, true)).toBe(21_600_000);
	});
});
