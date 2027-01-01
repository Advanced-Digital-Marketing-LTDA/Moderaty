import * as fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('$lib/server/protonMail', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/protonMail')>()),
	sendProtonMailEmail: mail.send
}));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { contactSubmissions } from '$lib/server/db/schema';
import { CONTACT_OPT_IN_TEXT } from '$lib/server/contact';

import { actions, load } from './+page.server';

setupTestDb(['contact_submissions']);

const DAY = 86_400_000;
const START = Date.UTC(2030, 0, 1);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const address = (token: string | null) => {
	const url = new URL('http://localhost/contact/verify');
	if (token !== null) url.searchParams.set('token', token);
	return url;
};
const view = (token: string | null) => load({ url: address(token) } as never) as Promise<unknown>;
const post = (token: string | null, confirm: string | null) => {
	const form = new FormData();
	if (confirm !== null) form.set('confirm', confirm);
	const url = address(token);
	return actions.default!({ url, request: new Request(url, { method: 'POST', body: form }) } as never) as Promise<unknown>;
};
const stored = () => testDb().db.select().from(contactSubmissions);

const step = fc.oneof(
	fc.constant({ kind: 'view' } as const),
	fc.record({ kind: fc.constant('post' as const), confirm: fc.oneof({ weight: 4, arbitrary: fc.constant('yes') }, fc.option(fc.string())), delivers: fc.boolean() }),
	fc.record({ kind: fc.constant('wait' as const), ms: fc.integer({ min: 1, max: 9 * DAY }) })
);

test('only an explicit, unexpired confirmation verifies a request, and its notice is delivered at most once', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				email: fc.emailAddress(),
				known: fc.boolean(),
				// A request verified before delivery tracking existed has nothing queued.
				seeded: fc.constantFrom('pending', 'delivered', 'historical'),
				lifetime: fc.integer({ min: -DAY, max: 7 * DAY })
			}),
			fc.array(step, { minLength: 1, maxLength: 8 }),
			async ({ email, known, seeded, lifetime }, steps) => {
				await wipeTables(['contact_submissions']);
				vi.setSystemTime(START);
				mail.send.mockReset();
				await testDb().db.insert(contactSubmissions).values({
					email, name: 'Fan', verificationToken: 'token', consentText: CONTACT_OPT_IN_TEXT, ip: '127.0.0.1', userAgent: 'test',
					status: seeded === 'pending' ? 'pending' : 'verified',
					verifiedAt: seeded === 'pending' ? null : new Date(START).toISOString(),
					notificationSentAt: seeded === 'delivered' ? new Date(START).toISOString() : null,
					expiresAt: new Date(START + lifetime).toISOString()
				});
				const token = known ? 'token' : 'someone-else';
				let verified = seeded !== 'pending';
				let due: number | null = null;
				let delivered = 0;
				const read = () => {
					if (!known) return { state: 'invalid', email: null };
					if (verified) return { state: due === null ? 'already_verified' : 'delivery_pending', email };
					return { state: Date.now() >= START + lifetime ? 'expired' : 'pending', email };
				};
				for (const action of steps) {
					const before = await stored();
					const sends = mail.send.mock.calls.length;
					if (action.kind === 'wait') {
						vi.setSystemTime(Date.now() + action.ms);
					} else if (action.kind === 'view') {
						expect(await view(token)).toEqual(read());
						expect(await stored()).toEqual(before);
						expect(mail.send).toHaveBeenCalledTimes(sends);
					} else if (action.confirm !== 'yes') {
						expect(await post(token, action.confirm)).toMatchObject({ status: 400 });
						expect(await stored()).toEqual(before);
						expect(mail.send).toHaveBeenCalledTimes(sends);
					} else {
						mail.send.mockImplementation(async () => {
							if (!action.delivers) throw new Error('private provider details');
							delivered += 1;
							return { messageId: '<sent@example.com>' };
						});
						let expected = read();
						if (known && !verified && expected.state === 'pending') {
							verified = true;
							due = Date.now();
							expected = { state: 'verified', email };
						} else if (known && verified) {
							expected = { state: 'already_verified', email };
						}
						if (known && due !== null) {
							if (due > Date.now()) expected = { state: 'delivery_pending', email };
							else if (action.delivers) due = null;
							else {
								due = Date.now() + 60_000;
								expected = { state: 'delivery_pending', email };
							}
						}
						expect(await post(token, 'yes')).toEqual(expected);
					}
				}
				const [row] = await stored();
				expect(row.status).toBe(verified ? 'verified' : 'pending');
				expect(delivered).toBeLessThanOrEqual(seeded === 'pending' ? 1 : 0);
				for (const [message] of mail.send.mock.calls) expect(message.replyTo).toBe(email);
			}
		),
		{ numRuns: 200 }
	);
});

test('a visit or confirmation without a token is refused', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.constant('')), fc.option(fc.string()), async (token, confirm) => {
			await expect(view(token)).rejects.toMatchObject({ status: 400 });
			await expect(post(token, confirm)).rejects.toMatchObject({ status: 400 });
		}),
		{ numRuns: 100 }
	);
});
