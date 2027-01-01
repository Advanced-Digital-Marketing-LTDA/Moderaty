import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, send: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('nodemailer', async () => (await import('./testsmtp')).mailServer((mail, timeout) => mocks.send(mail, timeout)));

import { DAY_MS, setupTestDb, testDb, wipeTables } from './testdb';
import './testarbitraries';
import { SMTP_ENV } from './testsmtp';
import { expectInformativeLogs } from './testlogs';
import { contactInputArb, localArb, markupArb, visibleText } from './testmail';
import { contactSubmissions } from './db/schema';
import { isBareAddress } from './protonMail';
import {
	CONTACT_VERIFICATION_TTL_MS,
	createOrReusePendingSubmission,
	getContactVerificationStatus,
	isUniqueViolation,
	MAX_MESSAGE_LENGTH,
	MAX_NAME_LENGTH,
	parseContactForm,
	submitContactRequest,
	verifyContactToken
} from './contact';

const TABLES = ['contact_submissions'];
setupTestDb(TABLES);

const START = Date.UTC(2030, 0, 1);
const stored = () => testDb().db.select().from(contactSubmissions).orderBy(contactSubmissions.id).all();

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(START);
	Object.assign(mocks.env, SMTP_ENV);
	mocks.env.APP_URL = 'https://moderaty.app';
	mocks.send.mockReset();
	mocks.send.mockResolvedValue({ messageId: '<accepted@example.com>' });
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

type Entry = string | Blob;
type Fields = { name: Entry[]; email: Entry[]; message: Entry[]; opt_in: Entry[] };

function parse(fields: Fields) {
	const form = new FormData();
	for (const [name, values] of Object.entries(fields)) for (const value of values) form.append(name, value);
	return parseContactForm(form);
}

const padArb = fc.constantFrom('', ' ', '\t ', '\r\n');
const lineArb = fc.string({ maxLength: 20 }).filter((line) => !/[\r\n]/.test(line));
/** A message as a browser sends it, next to the same message with plain line breaks. */
const messageArb = fc.tuple(fc.array(lineArb, { minLength: 1, maxLength: 4 }), fc.constantFrom('\r\n', '\r', '\n')).map(([lines, lineBreak]) => ({
	sent: lines.join(lineBreak),
	kept: lines.join('\n')
}));
const addressArb = fc.tuple(localArb, fc.domain()).map(([local, domain]) => `${local}@${domain}`).filter((email) => email.length <= 254);
const nameArb = fc.oneof(fc.string({ minLength: 1, maxLength: MAX_NAME_LENGTH }), fc.constant('x'.repeat(MAX_NAME_LENGTH))).filter((name) => name.trim() !== '');
const formArb = fc.record({ name: nameArb, email: addressArb, message: fc.option(messageArb, { freq: 4 }) });
const fieldsOf = (form: { name: string; email: string; message: { sent: string } | null }): Fields => ({
	name: [form.name],
	email: [form.email],
	message: form.message ? [form.message.sent] : [],
	opt_in: ['on']
});

test('a complete form is accepted with its address in one canonical form and its message intact, or null when blank', () => {
	fc.assert(
		fc.property(formArb, padArb, padArb, ({ name, email, message }, before, after) => {
			const fields = { ...fieldsOf({ name, email, message }), name: [before + name + after], email: [before + email + after] };
			expect(parse(fields)).toEqual({ ok: true, name: name.trim(), email: email.toLowerCase(), message: message?.kept.trim() ? message.kept : null });
		})
	);
});

test('the message limit counts each line break once and is exact', () => {
	fc.assert(
		fc.property(formArb, fc.integer({ min: 0, max: 50 }), fc.constantFrom(-1, 0, 1, 40), fc.constantFrom('\r\n', '\r', '\n'), fc.constantFrom('x', ' '), (form, breaks, over, lineBreak, filler) => {
			const rest = filler.repeat(MAX_MESSAGE_LENGTH + over - breaks);
			const result = parse({ ...fieldsOf(form), message: [lineBreak.repeat(breaks) + rest] });
			expect(result.ok).toBe(over <= 0);
			if (!result.ok) expect(result).toMatchObject({ error: expect.stringContaining(String(MAX_MESSAGE_LENGTH)), message: '\n'.repeat(breaks) + rest });
		})
	);
});

interface Flaw {
	broken: Partial<Fields>;
	says: RegExp;
}

const flawArb: fc.Arbitrary<Flaw> = fc.oneof(
	fc.constantFrom<Entry[]>([], ['off'], ['true'], ['']).map((opt_in) => ({ broken: { opt_in }, says: /opt-in/ })),
	fc.constantFrom<Entry[]>([], [''], [' \t\n']).map((name) => ({ broken: { name }, says: /\bname\b/ })),
	fc.integer({ min: 1, max: 50 }).map((over) => ({ broken: { name: ['x'.repeat(MAX_NAME_LENGTH + over)] }, says: new RegExp(`Name.*${MAX_NAME_LENGTH}`) })),
	fc
		.tuple(fc.oneof(fc.string(), fc.constant(new Blob(['file']))), fc.array(fc.oneof(fc.string(), fc.constant(new Blob(['file']))), { maxLength: 2 }))
		.filter(([first, rest]) => rest.length > 0 || typeof first !== 'string')
		.map(([first, rest]) => ({ broken: { message: [first, ...rest] }, says: /message/ })),
	// No address, two addresses, a display name, or any character that could break a mail header.
	fc
		.tuple(localArb, fc.domain(), fc.constantFrom(',', ';', ':', '<', '>', '"', '(', ')', '[', ']', '\\', ' ', '\n', '\x00', '\x7f', '@'), fc.nat())
		.map(([local, domain, bad, at]) => {
			const index = 1 + (at % (local.length + domain.length));
			const email = `${local}@${domain}z`;
			return { broken: { email: [email.slice(0, index) + bad + email.slice(index)] }, says: /e-mail/ };
		}),
	fc.tuple(localArb, fc.domain()).chain(([local, domain]) =>
		fc.constantFrom('', local, `@${domain}`, `${local}@`, `${local}@${domain.split('.')[0]}`, `${local}@.`, `${'x'.repeat(254 - domain.length)}@${domain}`).map((email) => ({ broken: { email: [email] }, says: /e-mail/ }))
	)
);

test('any one broken field refuses the form, says which one, and hands back what was typed', () => {
	fc.assert(
		fc.property(formArb, flawArb, (form, { broken, says }) => {
			const fields: Fields = { ...fieldsOf(form), ...broken };
			const typed = (values: Entry[]) => (typeof values[0] === 'string' ? values[0] : '');
			const result = parse(fields);
			expect(result).toEqual({
				ok: false,
				error: expect.stringMatching(says),
				name: typed(fields.name).trim(),
				email: typed(fields.email).trim(),
				message: typed(fields.message).replace(/\r\n?/g, '\n')
			});
		}),
		{ numRuns: 500 }
	);
});

test('the form never accepts an address the mail transport would refuse to send to', () => {
	const near = fc.array(fc.constantFrom('a', 'Z', '1', '.', "'", '@', ',', ';', '<', '>', ' ', '"', '\\', '\x01'), { maxLength: 8 }).map((parts) => parts.join(''));
	fc.assert(
		fc.property(fc.tuple(near, near).map(([local, domain]) => `${local}@${domain}.z`), (email) => {
			const result = parse({ name: ['Fan'], email: [email], message: [], opt_in: ['on'] });
			if (result.ok) expect(isBareAddress(result.email)).toBe(true);
			else expect(isBareAddress(email.trim()) && /^[^@]+@[^@]+\.z$/.test(email.trim())).toBe(false);
		}),
		{ numRuns: 1000 }
	);
});

// ---------------------------------------------------------------------------
// Requests waiting for confirmation
// ---------------------------------------------------------------------------

const visitorArb = fc.constantFrom('ann@example.com', 'bob@example.com');
const stepArb = fc.oneof(
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant('send' as const), email: visitorArb, shout: fc.boolean(), input: contactInputArb }) },
	fc.record({ kind: fc.constant('confirm' as const), email: visitorArb }),
	fc.record({ kind: fc.constant('wait' as const), ms: fc.constantFrom(1, DAY_MS, CONTACT_VERIFICATION_TTL_MS - 1, CONTACT_VERIFICATION_TTL_MS) })
);

interface Waiting {
	id: number;
	token: string;
	expires: number;
	input: object;
}

test('an address has one open request at a time, which keeps its link and takes the latest details until it is confirmed', async () => {
	expect(CONTACT_VERIFICATION_TTL_MS).toBe(7 * DAY_MS);
	await fc.assert(
		fc.asyncProperty(fc.array(stepArb, { minLength: 2, maxLength: 10 }), async (steps) => {
			await wipeTables(TABLES);
			let now = START;
			const open = new Map<string, Waiting>();
			const confirmed = new Map<string, string>();
			const tokens = new Set<string>();
			for (const step of steps) {
				vi.setSystemTime(now);
				if (step.kind === 'wait') now += step.ms;
				else if (step.kind === 'send') {
					vi.mocked(console.warn).mockClear();
					const before = open.get(step.email);
					const email = step.shout ? ` ${step.email.toUpperCase()} ` : step.email;
					const request = await createOrReusePendingSubmission({ ...step.input, email });
					expect(request).toMatchObject({ email: step.email, name: step.input.name, reused: before !== undefined });
					if (before) expect([request.id, request.verificationToken]).toEqual([before.id, before.token]);
					else expect(tokens).not.toContain(request.verificationToken);
					expect(request.verificationToken).toMatch(/^[0-9a-f]{64}$/);
					expect(Date.parse(request.expiresAt)).toBe(now + CONTACT_VERIFICATION_TTL_MS);
					tokens.add(request.verificationToken);
					// Only a lapsed request is found by colliding with it, and that is logged without the address.
					const lapsed = before !== undefined && before.expires <= now;
					expect(vi.mocked(console.warn).mock.calls).toHaveLength(lapsed ? 1 : 0);
					expectInformativeLogs(console.warn);
					expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(step.email);
					open.set(step.email, { id: request.id, token: request.verificationToken, expires: now + CONTACT_VERIFICATION_TTL_MS, input: step.input });
				} else {
					const request = open.get(step.email);
					const done = confirmed.get(step.email);
					if (done) {
						expect(await getContactVerificationStatus(done)).toEqual({ status: 'already_verified', email: step.email });
						expect(await verifyContactToken(done)).toEqual({ status: 'already_verified', email: step.email });
					}
					if (!request) continue;
					const live = request.expires > now;
					expect(await getContactVerificationStatus(request.token)).toEqual({ status: live ? 'pending' : 'expired', email: step.email });
					expect(await verifyContactToken(request.token)).toEqual({ status: live ? 'verified' : 'expired', email: step.email });
					if (live) {
						const row = (await stored()).find(({ id }) => id === request.id);
						expect(row).toMatchObject({ status: 'verified', verifiedAt: new Date(now).toISOString() });
						open.delete(step.email);
						confirmed.set(step.email, request.token);
					}
				}
				const pending = (await stored()).filter((row) => row.status === 'pending');
				expect(pending).toHaveLength(open.size);
				for (const [email, { id, token, expires, input }] of open) {
					expect(pending).toContainEqual(expect.objectContaining({ ...input, id, email, verificationToken: token, expiresAt: new Date(expires).toISOString(), verifiedAt: null }));
				}
			}
			expect(await stored()).toHaveLength(tokens.size);
		})
	);
});

test('a link nobody was sent is invalid and changes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(contactInputArb, fc.string(), async (input, token) => {
			await wipeTables(TABLES);
			await createOrReusePendingSubmission({ ...input, email: 'ann@example.com' });
			const before = await stored();
			expect(await getContactVerificationStatus(token)).toEqual({ status: 'invalid' });
			expect(await verifyContactToken(token)).toEqual({ status: 'invalid' });
			expect(await stored()).toEqual(before);
		}),
		{ numRuns: 100 }
	);
});

test('requests sent at the same moment, even while the link is being confirmed, never open two', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.boolean(), contactInputArb, async (count, confirming, input) => {
			await wipeTables(TABLES);
			const send = () => createOrReusePendingSubmission({ ...input, email: 'ann@example.com' });
			const first = confirming ? await send() : undefined;
			const [results] = await Promise.all([Promise.all(Array.from({ length: count }, send)), first && verifyContactToken(first.verificationToken)]);
			const rows = await stored();
			const pending = rows.filter((row) => row.status === 'pending');
			expect(pending.length).toBeLessThanOrEqual(1);
			expect(rows).toHaveLength(pending.length + (first ? 1 : 0));
			for (const { id, verificationToken } of results) expect(rows).toContainEqual(expect.objectContaining({ id, verificationToken }));
			if (!first) expect(results.filter((result) => !result.reused)).toHaveLength(1);
			// The database itself refuses a second open request.
			if (pending.length) {
				const { id: _, ...copy } = pending[0];
				await expect(testDb().db.insert(contactSubmissions).values({ ...copy, verificationToken: 'another' })).rejects.toThrow();
			}
		}),
		{ numRuns: 100 }
	);
});

test('only a uniqueness conflict counts as one, however deep it is wrapped, and a loop of causes ends', () => {
	const conflict = fc.constantFrom<object>(
		{ code: 'SQLITE_CONSTRAINT_UNIQUE' },
		new Error('UNIQUE constraint failed: contact_submissions.email')
	);
	const other = fc.oneof(
		fc.constantFrom('SQLITE_CONSTRAINT_FOREIGNKEY', 'SQLITE_CONSTRAINT_CHECK', 'SQLITE_CONSTRAINT_NOTNULL', 'SQLITE_BUSY').map((code) => ({ code })),
		fc.constantFrom<object>(new Error('NOT NULL constraint failed: contact_submissions.email'), { message: 123 }, { code: 5 }, {})
	);
	const wrap = (error: unknown, depth: number): unknown => (depth === 0 ? error : new Error('Failed query', { cause: wrap(error, depth - 1) }));
	fc.assert(
		fc.property(conflict, other, fc.integer({ min: 0, max: 6 }), fc.integer({ min: 1, max: 4 }), (unique, unrelated, depth, loop) => {
			expect(isUniqueViolation(wrap(unique, depth))).toBe(true);
			expect(isUniqueViolation(wrap(unrelated, depth))).toBe(false);
			const end = new Error('end');
			end.cause = wrap(end, loop);
			expect(isUniqueViolation(wrap(end, depth))).toBe(false);
		})
	);
	for (const nothing of [null, undefined]) expect(isUniqueViolation(nothing)).toBe(false);
});

// ---------------------------------------------------------------------------
// The confirmation e-mail
// ---------------------------------------------------------------------------

test('a request is stored before its link is mailed, and a failed mail is retried with the same link', async () => {
	await fc.assert(
		fc.asyncProperty(contactInputArb, markupArb, fc.webUrl(), fc.array(fc.boolean(), { maxLength: 3 }), async (input, secret, appUrl, attempts) => {
			await wipeTables(TABLES);
			mocks.env.APP_URL = appUrl;
			const request = { ...input, message: `private ${secret}`, email: 'ann@example.com' };
			const links: string[] = [];
			for (const delivers of [...attempts, true]) {
				mocks.send.mockReset();
				mocks.send.mockImplementation(async (mail) => {
					const [row, ...extra] = await stored();
					expect(extra).toEqual([]);
					expect(row).toMatchObject({ ...request, status: 'pending' });
					const link = new URL('/contact/verify', appUrl);
					link.searchParams.set('token', row.verificationToken);
					links.push(link.href);
					expect(mail).toEqual({ toEmail: request.email, subject: expect.stringMatching(/\S/), textPart: expect.any(String), htmlPart: expect.any(String) });
					for (const part of [mail.textPart, visibleText(mail.htmlPart)]) {
						expect(part).toContain(request.name);
						expect(part).toContain(link.href);
						expect(part).not.toContain(request.message);
					}
					expect(mail.htmlPart).toContain(`href="${link.href.replaceAll('&', '&amp;').replaceAll("'", '&#39;')}"`);
					expect(mail.htmlPart.replace(/<\/?p>|<a href="[^"<>]*">|<\/a>/g, '')).not.toMatch(/[<>]/);
					if (!delivers) throw new Error('SMTP unavailable');
				});
				const sending = submitContactRequest(request);
				if (delivers) expect(await sending).toMatchObject({ email: request.email, verifyUrl: links[0], expiresAt: expect.any(String) });
				else await expect(sending).rejects.toThrow('e-mail could not be sent');
				expect(mocks.send).toHaveBeenCalledTimes(1);
				expect(await stored()).toMatchObject([{ status: 'pending', message: request.message }]);
			}
			expect(new Set(links).size).toBe(1);
		}),
		{ numRuns: 100 }
	);
});

test('without a public address nothing is stored or sent, and the error names the setting', async () => {
	await fc.assert(
		fc.asyncProperty(contactInputArb, fc.constantFrom(undefined, ''), async (input, appUrl) => {
			mocks.env.APP_URL = appUrl;
			await expect(submitContactRequest({ ...input, email: 'ann@example.com' })).rejects.toThrow('APP_URL is not configured');
			expect(await stored()).toEqual([]);
			expect(mocks.send).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});
