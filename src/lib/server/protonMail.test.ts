import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, Socket, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';

import fc from 'fast-check';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	createTransport: vi.fn(),
	sendMail: vi.fn(),
	close: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('nodemailer', () => ({
	default: { createTransport: mocks.createTransport },
	createTransport: mocks.createTransport
}));

import './testarbitraries';
import { DeadlineExceededError } from './http';
import { expectInformativeLogs } from './testlogs';
import { localArb } from './testmail';
import { isBareAddress, ProtonMailConfigurationError, ProtonMailPreSubmissionDeadlineError, ProtonMailSubmissionError, sendProtonMailEmail, type ProtonMailMessage } from './protonMail';

const SENDER = 'no-reply@moderaty.app';
const TOKEN = 'smtp-token';
const LIMIT = 10_000;

beforeEach(() => {
	Object.assign(mocks.env, { PROTON_SMTP_USERNAME: SENDER, PROTON_SMTP_TOKEN: TOKEN, PROTON_FROM_NAME: undefined });
	resetTransport();
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function resetTransport() {
	mocks.createTransport.mockReset();
	mocks.sendMail.mockReset();
	mocks.close.mockReset();
	mocks.sendMail.mockImplementation(async (mail: { to: string }) => accepted(mail.to));
	mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail, close: mocks.close });
}

/** What the server answers when it took the message for this one recipient. */
const accepted = (email: string) => ({ messageId: '<msg-1@moderaty.app>', accepted: [email] as unknown[], rejected: [] as unknown, response: '250 2.0.0 Ok: queued as ABC123' });
const failureOf = (sending: Promise<unknown>) => sending.then(() => undefined, (error: unknown) => error);

const addressArb = fc.tuple(localArb, fc.domain()).map(([local, domain]) => `${local}@${domain}`).filter((email) => email.length <= 254);
const lineArb = fc.string({ minLength: 1, maxLength: 40 }).filter((line) => !/[\x00-\x1f\x7f]/.test(line));
const messageArb: fc.Arbitrary<ProtonMailMessage> = fc.record(
	{
		toEmail: addressArb,
		replyTo: addressArb,
		messageId: fc.tuple(fc.stringMatching(/^[a-zA-Z0-9._-]{1,20}$/), fc.domain()).map(([id, domain]) => `<${id}@${domain}>`),
		subject: lineArb,
		textPart: fc.string().map((text) => `text body ${text}`),
		htmlPart: fc.string().map((html) => `<p>html body ${html}</p>`)
	},
	{ requiredKeys: ['toEmail', 'subject', 'textPart', 'htmlPart'] }
);

test('a message goes to its one recipient unchanged, from the signed-in mailbox, over a connection that must be encrypted', async () => {
	await fc.assert(
		fc.asyncProperty(messageArb, addressArb, lineArb, fc.option(fc.oneof(lineArb, fc.constantFrom('', '  ')), { nil: undefined }), async (message, username, token, fromName) => {
			resetTransport();
			Object.assign(mocks.env, { PROTON_SMTP_USERNAME: username, PROTON_SMTP_TOKEN: token, PROTON_FROM_NAME: fromName });
			expect(await sendProtonMailEmail(message)).toEqual({ messageId: '<msg-1@moderaty.app>' });

			expect(mocks.createTransport).toHaveBeenCalledTimes(1);
			const [options] = mocks.createTransport.mock.calls[0];
			expect(options).toMatchObject({ host: 'smtp.protonmail.ch', port: 587, secure: false, requireTLS: true, auth: { user: username, pass: token }, tls: { rejectUnauthorized: true } });
			expect(options.socket).toBeInstanceOf(Socket);
			expect(options.socket.destroyed).toBe(true);
			expect(mocks.close).toHaveBeenCalled();
			const { toEmail, textPart, htmlPart, ...rest } = message;
			expect(mocks.sendMail.mock.calls).toEqual([[{ ...rest, from: { name: fromName?.trim() || 'Moderaty', address: username }, to: toEmail, text: textPart, html: htmlPart }]]);
			expect(Object.keys(mocks.sendMail.mock.calls[0][0])).toHaveLength(Object.keys(message).length + 1);
		})
	);
});

const CONTROL = [0, 9, 10, 13, 31, 127].map((code) => String.fromCharCode(code));
/** An address with one character in it that would split it, wrap it or break the header line. */
const brokenAddressArb = fc
	.tuple(addressArb, fc.constantFrom(',', ';', ':', '<', '>', '"', '(', ')', '[', ']', '\\', ' ', '@', ...CONTROL), fc.nat())
	.map(([email, bad, at]) => {
		const index = at % (email.length + 1);
		return email.slice(0, index) + bad + email.slice(index);
	});
const notAnAddressArb = fc.oneof(brokenAddressArb, localArb, fc.constant(''), fc.constant(`${'a'.repeat(250)}@b.co`), fc.constantFrom<unknown>(123, null, {}));
const brokenLineArb = fc.tuple(lineArb, fc.constantFrom(...CONTROL), lineArb).map((parts) => parts.join(''));

test('a part that could not be sent safely is refused by name before any connection', async () => {
	const body = fc.constantFrom<unknown>('', undefined, null, 5);
	const flaw = fc.oneof(
		notAnAddressArb.map((toEmail) => ({ broken: { toEmail }, says: /recipient/ })),
		notAnAddressArb.map((replyTo) => ({ broken: { replyTo }, says: /reply-to/ })),
		fc.oneof(lineArb.filter((id) => !/^<.*>$/.test(id)), fc.constantFrom<unknown>('', '<a>', '<a b@c>', '<a@b>\r\nBcc: c@d', 'x<a@b>', 7, null)).map((messageId) => ({ broken: { messageId }, says: /message-id/ })),
		fc.oneof(brokenLineArb, fc.constantFrom<unknown>('', undefined, 7)).map((subject) => ({ broken: { subject }, says: /subject/ })),
		body.map((textPart) => ({ broken: { textPart }, says: /body/ })),
		body.map((htmlPart) => ({ broken: { htmlPart }, says: /body/ }))
	);
	await fc.assert(
		fc.asyncProperty(messageArb, flaw, async (message, { broken, says }) => {
			await expect(sendProtonMailEmail({ ...message, ...broken } as never)).rejects.toThrow(says);
			expect(mocks.createTransport).not.toHaveBeenCalled();
		}),
		{ numRuns: 500 }
	);
});

test('a missing or unsafe setting is a configuration error that names it, before any connection', async () => {
	const flaw = fc.oneof(
		fc.tuple(fc.constantFrom('PROTON_SMTP_USERNAME', 'PROTON_SMTP_TOKEN'), fc.constantFrom(undefined, '')),
		fc.tuple(fc.constant('PROTON_SMTP_USERNAME'), fc.oneof(brokenAddressArb, localArb)),
		// Blank characters around the name are trimmed off, so an unsafe one has to sit inside it.
		fc.tuple(fc.constant('PROTON_FROM_NAME'), brokenLineArb.map((line) => `a${line}b`))
	);
	await fc.assert(
		fc.asyncProperty(messageArb, flaw, async (message, [setting, value]) => {
			resetTransport();
			Object.assign(mocks.env, { PROTON_SMTP_USERNAME: SENDER, PROTON_SMTP_TOKEN: TOKEN, PROTON_FROM_NAME: undefined, [setting]: value });
			const error = (await failureOf(sendProtonMailEmail(message))) as Error;
			expect(error).toBeInstanceOf(ProtonMailConfigurationError);
			expect(error.message).toMatch(new RegExp(`^${setting} .`));
			// Once the time is spent nothing else is looked at, so the send is put off rather than failed.
			expect(await failureOf(sendProtonMailEmail(message, Date.now()))).toBeInstanceOf(ProtonMailPreSubmissionDeadlineError);
			expect(mocks.createTransport).not.toHaveBeenCalled();
		})
	);
});

test('an address is one plain mailbox of at most 254 characters', () => {
	fc.assert(
		fc.property(addressArb, brokenAddressArb, fc.integer({ min: 250, max: 260 }), (email, broken, length) => {
			expect(isBareAddress(email)).toBe(true);
			expect(isBareAddress(broken)).toBe(false);
			expect(isBareAddress(`${'a'.repeat(length - 5)}@b.co`)).toBe(length <= 254);
		})
	);
});

// ---------------------------------------------------------------------------
// What the server answers
// ---------------------------------------------------------------------------

type Verdict = ReturnType<typeof accepted>;

test('only the server accepting exactly this recipient counts as sent', async () => {
	const proof = fc.constantFrom<(email: string) => Partial<Verdict>>(
		() => ({}),
		(email) => ({ accepted: [email.toUpperCase()] }),
		(email) => ({ accepted: [{ address: email }] }),
		() => ({ rejected: undefined }),
		() => ({ response: '250-Ok' })
	);
	const doubt = fc.constantFrom<[string, string, (email: string) => unknown]>(
		['permanent', 'recipient_rejected', (email) => ({ ...accepted(email), rejected: [email] })],
		...[
			() => undefined,
			() => null,
			() => ({ messageId: '<x>' }),
			(email: string) => ({ ...accepted(email), accepted: [] }),
			(email: string) => ({ ...accepted(email), accepted: undefined }),
			(email: string) => ({ ...accepted(email), accepted: [`x${email}`] }),
			(email: string) => ({ ...accepted(email), accepted: [email, `x${email}`] }),
			(email: string) => ({ ...accepted(email), accepted: [null] }),
			(email: string) => ({ ...accepted(email), accepted: [{ address: 5 }] }),
			(email: string) => ({ ...accepted(email), response: '451 4.7.1 250 later' }),
			(email: string) => ({ ...accepted(email), response: '2500' }),
			(email: string) => ({ ...accepted(email), response: undefined }),
			(email: string) => ({ ...accepted(email), messageId: undefined }),
			(email: string) => ({ ...accepted(email), messageId: '' })
		].map((info): [string, string, (email: string) => unknown] => ['unknown', 'malformed_acceptance', info])
	);
	await fc.assert(
		fc.asyncProperty(messageArb, proof, doubt, async (message, proven, [outcome, category, info]) => {
			mocks.sendMail.mockResolvedValue({ ...accepted(message.toEmail), ...proven(message.toEmail) });
			expect(await sendProtonMailEmail(message)).toEqual({ messageId: '<msg-1@moderaty.app>' });

			vi.mocked(console.error).mockClear();
			mocks.close.mockClear();
			mocks.sendMail.mockResolvedValue(info(message.toEmail));
			const error = await failureOf(sendProtonMailEmail(message));
			expect(error).toBeInstanceOf(ProtonMailSubmissionError);
			expect(error).toMatchObject({ outcome, category, message: expect.stringMatching(/^e-mail could not be sent \(.+\)$/) });
			expect(mocks.close).toHaveBeenCalled();
			expect(console.error).toHaveBeenCalledTimes(1);
			expectInformativeLogs(console.error);
		}),
		{ numRuns: 300 }
	);
});

const anyCase = (word: string) => fc.constantFrom(word, word.toLowerCase());
const refusalArb = fc.integer({ min: 400, max: 599 });
const perhaps = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: undefined });
/** What can go wrong while sending, and what it proves: nothing was taken (retry or give up), or nobody can tell. */
const smtpErrorArb = fc.oneof(
	fc.record({ error: fc.record({ code: fc.constant('EAUTH'), responseCode: perhaps(refusalArb), command: fc.constant('AUTH PLAIN') }), proves: fc.constant(['retryable', 'authentication']) }),
	fc.record({ error: fc.record({ code: fc.constantFrom('ETIMEDOUT', 'ESOCKETTIMEOUT'), command: perhaps(fc.constantFrom('CONN', 'DATA')) }), proves: fc.constant(['unknown', 'timeout']) }),
	fc.record({ error: fc.record({ code: fc.constant('EENVELOPE'), responseCode: perhaps(refusalArb), command: anyCase('MAIL FROM') }), proves: fc.constant(['retryable', 'sender_rejected']) }),
	fc.tuple(perhaps(refusalArb), perhaps(fc.constant('RCPT TO'))).map(([responseCode, command]) => ({
		error: { code: 'EENVELOPE', responseCode, command },
		proves: [responseCode !== undefined && responseCode < 500 ? 'retryable' : 'permanent', 'recipient_rejected']
	})),
	fc.record({ error: fc.record({ code: fc.constantFrom('CERT_HAS_EXPIRED', 'ETLS', 'ERR_SSL_WRONG_VERSION', 'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') }), proves: fc.constant(['retryable', 'tls']) }),
	fc.tuple(refusalArb, perhaps(fc.constantFrom('EMESSAGE', 'EDNS')), perhaps(fc.constantFrom('DATA', 'CONN'))).map(([responseCode, code, command]) => ({
		error: { code, responseCode, command },
		proves: responseCode < 500 ? ['retryable', 'throttled'] : ['permanent', 'rejected']
	})),
	fc.record({ error: fc.constant({ code: 'EDNS' }), proves: fc.constant(['retryable', 'dns']) }),
	fc.record({
		error: fc.record({ code: fc.constantFrom('ECONNECTION', 'ESOCKET'), command: fc.constantFrom('EHLO', 'HELO', 'STARTTLS', 'AUTH PLAIN', 'AUTH', 'MAIL FROM', 'RCPT TO').chain(anyCase) }),
		proves: fc.constant(['retryable', 'smtp'])
	}),
	// The connection is reported the same way before and after the body was taken, so neither is proof.
	fc.record({
		error: fc.oneof(
			fc.record({ code: perhaps(fc.constantFrom<unknown>('ECONNECTION', 'ESOCKET', 5)), responseCode: fc.constantFrom<unknown>(undefined, NaN, Infinity, 250, 399, '550'), command: fc.constantFrom<unknown>(undefined, 'CONN', 'DATA', 'XEHLO', 'EHLO2', 7) }),
			fc.constantFrom(undefined, null, 'gone')
		),
		proves: fc.constant(['unknown', 'smtp'])
	})
);

test('every failure says whether the message may have gone out, and logs codes but never content or replies', async () => {
	await fc.assert(
		fc.asyncProperty(messageArb, smtpErrorArb, async (message, { error, proves: [outcome, category] }) => {
			vi.mocked(console.error).mockClear();
			mocks.close.mockClear();
			mocks.sendMail.mockRejectedValue(typeof error === 'object' && error ? Object.assign(new Error('raw reply'), { response: 'raw reply' }, error) : error);
			const failure = await failureOf(sendProtonMailEmail(message));
			expect(failure).toBeInstanceOf(ProtonMailSubmissionError);
			expect(failure).toMatchObject({ outcome, category, message: expect.stringMatching(/^e-mail could not be sent \([^()]+\)$/) });
			expect(mocks.close).toHaveBeenCalled();

			expect(console.error).toHaveBeenCalledTimes(1);
			expectInformativeLogs(console.error);
			const said = vi.mocked(console.error).mock.calls[0].join(' ');
			for (const key of ['code', 'responseCode', 'command'] as const) {
				const value: unknown = (error as Record<string, unknown> | null | undefined)?.[key];
				if (typeof value === (key === 'responseCode' ? 'number' : 'string') && value === value && value !== Infinity) expect(said).toContain(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
			}
			for (const secret of ['raw reply', TOKEN, message.toEmail, message.textPart, message.htmlPart]) expect(said).not.toContain(secret);
		}),
		{ numRuns: 1000 }
	);
});

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

test('a send ends at ten seconds or the caller\'s deadline, whichever is first, and takes its connection with it', async () => {
	await fc.assert(
		fc.asyncProperty(
			messageArb,
			fc.record({
				budget: fc.option(fc.integer({ min: -5, max: 15_000 }), { nil: undefined, freq: 5 }),
				setup: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 8_000 })),
				reply: fc.integer({ min: 0, max: 15_000 }),
				closeFails: fc.boolean()
			}),
			async (message, { budget, setup, reply, closeFails }) => {
				// An answer on the same millisecond as the end has no winner, so it arrives just after.
				const left = Math.min(LIMIT, (budget ?? Infinity) - setup);
				const answers = reply === left ? left + 1 : reply;
				vi.useFakeTimers();
				const start = Date.now();
				resetTransport();
				vi.mocked(console.error).mockClear();
				mocks.createTransport.mockImplementation(() => {
					vi.setSystemTime(start + setup);
					return { sendMail: mocks.sendMail, close: mocks.close };
				});
				mocks.sendMail.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(accepted(message.toEmail)), answers)));
				let settled = false;
				const sending = sendProtonMailEmail(message, budget === undefined ? undefined : start + budget).then(
					(value) => ({ value, error: undefined }),
					(error: unknown) => ({ value: undefined, error })
				);
				void sending.then(() => (settled = true));

				if (budget !== undefined && budget <= setup) {
					// Spent before anything could be submitted, so it is safe to send again.
					const { error } = await sending;
					expect(error).toBeInstanceOf(ProtonMailPreSubmissionDeadlineError);
					expect(error).toMatchObject({ outcome: 'retryable', category: 'deadline_before_submission' });
					expect(mocks.sendMail).not.toHaveBeenCalled();
					expect(mocks.createTransport).toHaveBeenCalledTimes(budget > 0 ? 1 : 0);
					if (budget > 0) expect(mocks.createTransport.mock.calls[0][0].socket.destroyed).toBe(true);
					expect(mocks.close).toHaveBeenCalledTimes(budget > 0 ? 1 : 0);
				} else {
					const [options] = mocks.createTransport.mock.calls[0];
					const phase = Math.min(LIMIT, budget ?? LIMIT);
					expect(options).toMatchObject({ connectionTimeout: phase, greetingTimeout: phase, socketTimeout: phase, dnsTimeout: phase });
					const end = Math.min(left, answers);
					if (closeFails && answers > left) mocks.close.mockImplementationOnce(() => {
						throw new Error('already closed');
					});

					if (end > 0) {
						await vi.advanceTimersByTimeAsync(end - 1);
						expect([settled, options.socket.destroyed]).toEqual([false, false]);
					}
					await vi.advanceTimersByTimeAsync(1);
					expect(options.socket.destroyed).toBe(true);
					expect(mocks.close).toHaveBeenCalled();
					const { value, error } = await sending;
					if (answers < left) expect(value).toEqual({ messageId: '<msg-1@moderaty.app>' });
					else if (left === LIMIT && (budget === undefined || budget - setup > LIMIT)) expect(error).toMatchObject({ outcome: 'unknown', category: 'timeout', message: expect.stringContaining('timed out') });
					else {
						expect(error).toBeInstanceOf(DeadlineExceededError);
						expect(error).not.toBeInstanceOf(ProtonMailPreSubmissionDeadlineError);
					}
					expectInformativeLogs(console.error);
					expect(vi.getTimerCount()).toBe(answers < left ? 0 : 1);
					await vi.runAllTimersAsync();
					vi.useRealTimers();
				}
			}
		),
		{ numRuns: 300 }
	);
});

test('when the clock passes the deadline during a send, a proven delivery stays delivered and anything else is a deferral', async () => {
	await fc.assert(
		fc.asyncProperty(messageArb, fc.integer({ min: 1, max: 9_000 }), fc.integer({ min: 0, max: 5_000 }), fc.constantFrom('accepted', 'unproven', 'failed'), async (message, budget, late, result) => {
			vi.useFakeTimers();
			const deadline = Date.now() + budget;
			mocks.sendMail.mockImplementation(async () => {
				vi.setSystemTime(deadline + late);
				if (result === 'failed') throw new Error('gone');
				return result === 'accepted' ? accepted(message.toEmail) : { messageId: '<x>' };
			});
			const sending = sendProtonMailEmail(message, deadline);
			if (result === 'accepted') expect(await sending).toEqual({ messageId: '<msg-1@moderaty.app>' });
			else expect(await failureOf(sending)).toBeInstanceOf(DeadlineExceededError);
		})
	);
});

test('a deadline that ends a send is a deadline even if the clock has not caught up with the timer', async () => {
	await fc.assert(
		fc.asyncProperty(messageArb, fc.integer({ min: 1, max: LIMIT }), async (message, budget) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
			mocks.sendMail.mockReturnValue(new Promise(() => {}));
			const failure = failureOf(sendProtonMailEmail(message, 1_000_000 + budget));
			await vi.advanceTimersByTimeAsync(budget);
			expect(await failure).toBeInstanceOf(DeadlineExceededError);
			now.mockRestore();
		}),
		{ numRuns: 100 }
	);
});

/**
 * Controlled local SMTP integration check (MOD-118): mocked sendMail alone
 * cannot prove the transport negotiates STARTTLS or that the deadline guard
 * tears down a real socket. The nodemailer factory is swapped for a REAL
 * transport redirected to an in-process server — host, port and the trust
 * root are the only overrides; every other option (requireTLS, token auth,
 * phase budgets) is the production value, and all of sendProtonMailEmail's
 * own validation, timing and acceptance logic runs unmodified.
 */
describe('local SMTP integration', () => {
	interface SmtpSession {
		commands: string[]; // every client line, pre- and post-TLS
		sawStarttls: boolean;
		sawPostTlsEhlo: boolean;
		authUser: string | null;
		authSecret: string | null;
		mailFrom: string | null;
		rcptTo: string[];
		data: string;
		ended: Promise<void>; // resolves when the client socket fully closes
	}

	let secureContext: SecureContext;
	let realCreateTransport: typeof import('nodemailer').createTransport;
	let server: Server;
	let serverPort: number;
	let sessions: SmtpSession[];
	let sockets: Socket[];
	let greet: boolean;
	let authOk: boolean;
	let stallDataMs: number;
	let disconnectAfterData: boolean;

	beforeAll(async () => {
		realCreateTransport = (await vi.importActual<typeof import('nodemailer')>('nodemailer')).createTransport;
		// Throwaway self-signed cert, generated per run and deleted with the
		// tmpdir — the client still disables verification explicitly below.
		const dir = mkdtempSync(join(tmpdir(), 'proton-mail-test-'));
		try {
			execFileSync(
				'openssl',
				['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '2', '-subj', '/CN=localhost'],
				{ stdio: 'pipe' }
			);
			secureContext = createSecureContext({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	beforeEach(async () => {
		sessions = [];
		sockets = [];
		greet = true;
		authOk = true;
		stallDataMs = 0;
		disconnectAfterData = false;
		server = createServer((socket) => {
			sockets.push(socket);
			const session: SmtpSession = {
				commands: [],
				sawStarttls: false,
				sawPostTlsEhlo: false,
				authUser: null,
				authSecret: null,
				mailFrom: null,
				rcptTo: [],
				data: '',
				ended: new Promise((resolve) => socket.once('close', resolve))
			};
			sessions.push(session);
			let tls = false;
			let inData = false;
			let buffer = '';
			let tlsSocket: TLSSocket | undefined;
			const wire = () => (tls ? tlsSocket! : socket);
			const write = (line: string) => wire().write(line + '\r\n');
			const command = (line: string) => {
				session.commands.push(line);
				const verb = line.split(' ')[0].toUpperCase();
				switch (verb) {
					case 'EHLO':
					case 'HELO':
						if (!tls) {
							// AUTH is advertised ONLY post-TLS, so a client that
							// skipped STARTTLS cannot reach credentials.
							write('250-localhost');
							write('250-STARTTLS');
							write('250 8BITMIME');
						} else {
							session.sawPostTlsEhlo = true;
							write('250-localhost');
							write('250-AUTH PLAIN LOGIN');
							write('250 8BITMIME');
						}
						return;
					case 'STARTTLS':
						session.sawStarttls = true;
						write('220 2.0.0 Ready to start TLS');
						socket.removeListener('data', feed);
						tlsSocket = new TLSSocket(socket, { isServer: true, secureContext });
						// An abrupt client RST is the asserted outcome of the
						// teardown tests — it must not crash the fixture.
						tlsSocket.on('error', () => {});
						tlsSocket.on('data', feed);
						tls = true;
						return;
					case 'AUTH': {
						if (!tls) return write('530 5.7.0 Must issue a STARTTLS command first');
						const parts = Buffer.from(line.split(' ')[2] ?? '', 'base64')
							.toString('utf8')
							.split('\0');
						session.authUser = parts[1] ?? null;
						session.authSecret = parts[2] ?? null;
						write(authOk ? '235 2.7.0 Authentication succeeded' : '535 5.7.8 Authentication credentials invalid');
						return;
					}
					case 'MAIL':
						if (!tls) return write('530 5.7.0 Must issue a STARTTLS command first');
						session.mailFrom = /<([^>]*)>/.exec(line)?.[1] ?? null;
						return write('250 2.1.0 OK');
					case 'RCPT':
						if (!tls) return write('530 5.7.0 Must issue a STARTTLS command first');
						session.rcptTo.push(/<([^>]*)>/.exec(line)?.[1] ?? line);
						return write('250 2.1.5 OK');
					case 'DATA': {
						if (!tls) return write('530 5.7.0 Must issue a STARTTLS command first');
						if (stallDataMs > 0) {
							// Hold the 354 past the caller deadline while emitting
							// multiline continuations — inbound bytes keep the
							// client's socketTimeout from firing, so only the
							// whole-operation guard can end the session (MOD-238).
							const chatter = setInterval(() => {
								const w = wire();
								if (w.destroyed || !w.writable) return clearInterval(chatter);
								w.write('354-still preparing\r\n');
							}, 50);
							const stall = setTimeout(() => {
								clearInterval(chatter);
								const w = wire();
								if (!(w.destroyed || !w.writable)) {
									inData = true;
									write('354 End data with <CR><LF>.<CR><LF>');
								}
							}, stallDataMs);
							// A teardown that wins the race drains both pending
							// callbacks with the session — a surviving timer would
							// retain the closure and keep firing against dead
							// sockets after the test ends (codeant).
							socket.once('close', () => {
								clearInterval(chatter);
								clearTimeout(stall);
							});
							return;
						}
						inData = true;
						return write('354 End data with <CR><LF>.<CR><LF>');
					}
					case 'RSET':
					case 'NOOP':
						return write('250 2.0.0 OK');
					case 'QUIT':
						write('221 2.0.0 Bye');
						return wire().end();
					default:
						return write('502 5.5.2 Command not recognized');
				}
			};
			const feed = (chunk: Buffer) => {
				buffer += chunk.toString('utf8');
				let boundary;
				while ((boundary = buffer.indexOf('\r\n')) >= 0) {
					const line = buffer.slice(0, boundary);
					buffer = buffer.slice(boundary + 2);
					if (inData) {
						if (line === '.') {
							inData = false;
							if (disconnectAfterData) { wire().end(); return; }
							write('250 2.0.0 Ok: queued as TEST-QUEUE-1');
						} else {
							session.data += line + '\n';
						}
					} else {
						command(line);
					}
				}
			};
			socket.on('data', feed);
			socket.on('error', () => {}); // client teardown asserts the close; RST is expected
			if (greet) write('220 localhost ESMTP test server');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		serverPort = (server.address() as { port: number }).port;
		// Same interception point as the unit tests, but the factory now builds
		// a genuine transport against the local server instead of a stub.
		mocks.createTransport.mockImplementation((options: Record<string, unknown>) =>
			realCreateTransport({
				...options,
				host: '127.0.0.1',
				port: serverPort,
				tls: { ...(options.tls as Record<string, unknown>), rejectUnauthorized: false }
			})
		);
	});

	afterEach(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise((resolve) => server.close(resolve));
	});

	// Real mailboxes only: the SMTP client quotes a local part with a stray dot, which the server then reads as another address.
	const wireMessageArb = messageArb.filter(({ toEmail }) => !/^\.|\.\.|\.@/.test(toEmail)).map((message) => ({ ...message, subject: 'Hello', textPart: 'plain body', htmlPart: '<p>html body</p>' }));

	test('the message, the sign-in and the envelope only travel after the connection is encrypted', async () => {
		await fc.assert(
			fc.asyncProperty(wireMessageArb, fc.stringMatching(/^[A-Za-z0-9]{1,20}$/), async (message, token) => {
				sessions = [];
				mocks.env.PROTON_SMTP_TOKEN = token;
				const { messageId } = await sendProtonMailEmail(message);

				expect(sessions).toHaveLength(1);
				const [session] = sessions;
				// The server answers 530 to anything but a greeting sent in plaintext.
				expect(session).toMatchObject({ sawStarttls: true, sawPostTlsEhlo: true, authUser: SENDER, authSecret: token, mailFrom: SENDER });
				expect(session.rcptTo.map((email) => email.toLowerCase())).toEqual([message.toEmail.toLowerCase()]);
				for (const part of [messageId, 'text/plain', 'text/html', 'plain body', 'html body']) expect(session.data).toContain(part);
				if (message.messageId) expect(messageId).toBe(message.messageId);
				await session.ended;
			}),
			{ numRuns: 100 }
		);
	});

	test('a server that hangs up after taking the whole body leaves the outcome unknown', async () => {
		disconnectAfterData = true;
		await fc.assert(
			fc.asyncProperty(wireMessageArb, async (message) => {
				sessions = [];
				await expect(sendProtonMailEmail(message)).rejects.toMatchObject({ outcome: 'unknown' });
				expect(sessions[0].data).toContain('html body');
			}),
			{ numRuns: 100 }
		);
	});

	test('a refused sign-in is an authentication failure and sends no envelope', async () => {
		authOk = false;
		await fc.assert(
			fc.asyncProperty(wireMessageArb, async (message) => {
				sessions = [];
				await expect(sendProtonMailEmail(message)).rejects.toMatchObject({ outcome: 'retryable', category: 'authentication' });
				expect(sessions[0]).toMatchObject({ sawStarttls: true, authUser: SENDER, mailFrom: null });
			}),
			{ numRuns: 100 }
		);
	});

	test('a deadline cuts the real connection, whether the server never greets or stalls before the body', async () => {
		await fc.assert(
			fc.asyncProperty(wireMessageArb, fc.boolean(), async (message, greets) => {
				sessions = [];
				greet = greets;
				stallDataMs = 600;
				// The ten-second limit is far off, so either name for running out of time is the deadline's.
				await expect(sendProtonMailEmail(message, Date.now() + 300)).rejects.toThrow(/deadline exceeded|timed out/);
				expect(sessions).toHaveLength(1);
				await sessions[0].ended;
				expect(sessions[0].commands.at(-1)).toBe(greets ? 'DATA' : undefined);
				expect(sessions[0].data).toBe('');
			}),
			{ numRuns: 100 }
		);
		// Each case waits out a real deadline.
	}, 120_000);
});
