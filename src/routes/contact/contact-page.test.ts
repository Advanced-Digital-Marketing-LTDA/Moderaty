import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {
		APP_URL: 'http://localhost:5173'
	} as Record<string, string | undefined>,
	sendProtonMailEmail: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/protonMail', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/protonMail')>()),
	sendProtonMailEmail: mocks.sendProtonMailEmail
}));

import { setupTestDb, testDb } from '$lib/server/testdb';
import { contactSubmissions } from '$lib/server/db/schema';
import { CONTACT_OPT_IN_TEXT } from '$lib/server/contact';

import { actions, load } from './+page.server';
import Page from './+page.svelte';

setupTestDb(['contact_submissions']);

function contactRequest(fields: Record<string, string>) {
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) form.set(key, value);
	return new Request('http://localhost/contact', {
		method: 'POST',
		body: form,
		headers: { 'user-agent': 'moderaty-test/1.0' }
	});
}

/** Calls the default action; fail() resolves to ActionFailure, redirect throws. */
async function captureAction(fields: Record<string, string>) {
	try {
		return await actions.default({
			request: contactRequest(fields),
			getClientAddress: () => '203.0.113.7'
		} as never);
	} catch (e) {
		return e as { status: number; location?: string };
	}
}

const VALID = { name: 'Fan', email: 'fan@example.com', opt_in: 'on' };

async function pendingRows() {
	return testDb().db.select().from(contactSubmissions);
}

beforeEach(() => {
	mocks.env.APP_URL = 'http://localhost:5173';
	mocks.sendProtonMailEmail.mockReset();
	mocks.sendProtonMailEmail.mockResolvedValue({ messageId: '<msg-1@moderaty.app>' });
});

describe('contact load', () => {
	test('passes the opt-in sentence and sent=false by default', async () => {
		const data = (await load({ url: new URL('http://localhost/contact') } as never)) as {
			optInText: string;
			sent: boolean;
		};
		expect(data).toEqual({ optInText: CONTACT_OPT_IN_TEXT, sent: false });
	});

	test('exposes sent=true after the ?sent=1 redirect', async () => {
		const data = (await load({ url: new URL('http://localhost/contact?sent=1') } as never)) as {
			optInText: string;
			sent: boolean;
		};
		expect(data.sent).toBe(true);
	});
});

describe('contact action', () => {
	test('records the pending row with consent evidence, sends the verification e-mail, and redirects to ?sent=1', async () => {
		const outcome = await captureAction(VALID);
		expect(outcome).toMatchObject({ status: 303, location: '/contact?sent=1' });

		const rows = await pendingRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			email: 'fan@example.com',
			name: 'Fan',
			status: 'pending',
			consentText: CONTACT_OPT_IN_TEXT,
			ip: '203.0.113.7',
			userAgent: 'moderaty-test/1.0'
		});

		expect(mocks.sendProtonMailEmail).toHaveBeenCalledTimes(1);
		const sent = mocks.sendProtonMailEmail.mock.calls[0][0];
		expect(sent.toEmail).toBe('fan@example.com');
		expect(sent.textPart).toContain(`http://localhost:5173/contact/verify?token=${rows[0].verificationToken}`);
	});

	test('rejects a submission without the opt-in box (400) and writes nothing', async () => {
		const outcome = await captureAction({ name: 'Fan', email: 'fan@example.com' });
		expect(outcome).toMatchObject({ status: 400 });
		expect(await pendingRows()).toHaveLength(0);
		expect(mocks.sendProtonMailEmail).not.toHaveBeenCalled();
	});

	test('rejects an invalid e-mail (400) and writes nothing', async () => {
		const outcome = await captureAction({ name: 'Fan', email: 'not-an-email', opt_in: 'on' });
		expect(outcome).toMatchObject({ status: 400 });
		expect(await pendingRows()).toHaveLength(0);
		expect(mocks.sendProtonMailEmail).not.toHaveBeenCalled();
	});

	test('fails loudly (500) with a generic message when the send fails, keeping the pending row for retry', async () => {
		// Reject with provider-shaped detail a leaked error would carry — the
		// visible message must be exactly the generic string, not merely free
		// of one pattern (cubic).
		mocks.sendProtonMailEmail.mockRejectedValue(new Error('SMTP 535 5.7.8 authentication failed for smtp-token'));
		const outcome = await captureAction(VALID);
		expect(outcome).toMatchObject({ status: 500 });
		const data = outcome as { data?: { error?: string } };
		expect(data.data?.error).toBe(
			'We could not send the verification e-mail right now — please try again in a few minutes.'
		);

		const rows = await pendingRows();
		expect(rows).toHaveLength(1);
		expect(rows[0].status).toBe('pending');
	});

	test('resubmission with the same e-mail reuses the pending row and re-sends the same token', async () => {
		await captureAction(VALID);
		const firstRows = await pendingRows();
		const outcome = await captureAction({ ...VALID, name: 'Fan Two' });
		expect(outcome).toMatchObject({ status: 303 });

		const rows = await pendingRows();
		expect(rows).toHaveLength(1);
		expect(rows[0].id).toBe(firstRows[0].id);
		expect(rows[0].verificationToken).toBe(firstRows[0].verificationToken);
		expect(rows[0].name).toBe('Fan Two');
		expect(mocks.sendProtonMailEmail).toHaveBeenCalledTimes(2);
	});
});

test('retains message on validation and transport failures and persists it on retry', async () => {
	const message = 'Line one\nLine two';
	const invalid = await captureAction({ ...VALID, email: 'bad', message });
	expect(invalid).toMatchObject({ status: 400, data: { values: { message } } });
	mocks.sendProtonMailEmail.mockRejectedValueOnce(new Error('SMTP failed'));
	const failed = await captureAction({ ...VALID, message });
	expect(failed).toMatchObject({ status: 500, data: { values: { message } } });
	expect((await pendingRows())[0].message).toBe(message);
	await captureAction({ ...VALID, message: 'Updated\nrequest' });
	expect(await pendingRows()).toHaveLength(1);
	expect((await pendingRows())[0].message).toBe('Updated\nrequest');
});

const token = fc.stringMatching(/^[A-Za-z0-9]{8,32}$/);
const lines = fc.array(token, { minLength: 1, maxLength: 3 }).map((words) => words.join('\n'));
const renderPage = (data: unknown, form: unknown = null) => render(Page, { props: { data, form } as never }).body;

test('a failed submission is announced and keeps everything the visitor typed, beside the logged opt-in sentence', () => {
	fc.assert(
		fc.property(token, token, token, lines, token, (error, name, email, message, optInText) => {
			const body = renderPage({ sent: false, optInText }, { error, values: { name, email, message } });
			expect(body).toMatch(new RegExp(`role="alert"[^>]*>${error}<`));
			expect(body).toMatch(new RegExp(`<input[^>]*name="name"[^>]*value="${name}"`));
			expect(body).toMatch(new RegExp(`<input[^>]*name="email"[^>]*value="${email}"`));
			expect(body).toMatch(new RegExp(`<textarea[^>]*name="message"[^>]*>${message}</textarea>`));
			expect(body).toMatch(/<input[^>]*name="opt_in"/);
			expect(body).toContain(optInText);
			// Every field keeps its label, type and limit.
			const fields = [...body.matchAll(/<(?:input|textarea)\b[^>]*\bid="([^"]+)"/g)].map((match) => match[1]);
			expect(fields).toHaveLength(4);
			for (const id of fields) expect(body).toContain(`for="${id}"`);
			expect(body).toMatch(/<input[^>]*name="email"[^>]*type="email"/);
			expect(body).toMatch(/<input[^>]*name="opt_in"[^>]*type="checkbox"[^>]*required/);
			expect(body).toMatch(/<textarea[^>]*name="message"[^>]*maxlength="2000"/);
			expect(body).toMatch(/<button[^>]*type="submit"/);
		})
	);
});

test('the form gives way to a status message once the e-mail is sent', () => {
	fc.assert(
		fc.property(fc.boolean(), token, (sent, optInText) => {
			const body = renderPage({ sent, optInText });
			expect(body.includes('name="opt_in"')).toBe(!sent);
			expect(body.includes('role="status"')).toBe(sent);
			// A first visit starts with every field empty.
			expect(body).not.toMatch(/<input[^>]*name="(?:name|email)"[^>]*value="[^"]/);
			expect(body).not.toMatch(/<textarea[^>]*>[^<]/);
		})
	);
});
