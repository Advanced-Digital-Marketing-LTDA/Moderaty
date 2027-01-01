import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { withoutHtmlComments } from '../blogs/article-text';
import { t } from '$lib/i18n/messages';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

vi.mock('$lib/server/session', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/server/session')>();
	return { ...actual, createSession: vi.fn(actual.createSession) };
});

import { seedConsent, seedUser, setupTestDb, testDb, wipeTables, TEST_OWNER } from '$lib/server/testdb';
import { makeCookies } from '$lib/server/testcookies';
import { channels, consents, memberships, organizations, sessions, signupAlerts, users, welcomeEmails } from '$lib/server/db/schema';
import {
	CONSENT_CHECKBOX_TEXT,
	LEGAL_VERSION,
	MARKETING_CHECKBOX_TEXT,
	PENDING_CONSENT_COOKIE,
	PRIVACY_NOTICE_TEXT,
	REFUND_NOTICE_TEXT,
	parkPendingConsent,
	readPendingConsent,
	type PendingConsent
} from '$lib/server/legal';
import { createSession, getSessionUser, SESSION_COOKIE, type SessionUser } from '$lib/server/session';

import { actions, load } from './+page.server';
import Page from './+page.svelte';

const TABLES = ['welcome_emails', 'signup_alerts', 'consents', 'sessions', 'memberships', 'organizations', 'channels', 'users'];
setupTestDb(TABLES);

test('the page shows exactly the sentence that will be logged, unticked, and announces errors', () => {
	const word = fc.stringMatching(/^[A-Za-z0-9]{1,12}$/);
	// The page needs all three document titles; the words around them are free.
	const filler = fc.array(word, { maxLength: 4 }).map((words) => words.join(' '));
	const sentence = fc
		.tuple(filler, filler, filler, filler)
		.map(([a, b, c, d]) => [a, 'Terms of Service', b, 'Privacy Policy', c, 'Data Processing Agreement', d].filter(Boolean).join(' '));
	fc.assert(
		fc.property(sentence, fc.option(word, { nil: null }), word, word, fc.constantFrom('new', 'existing'), fc.option(word, { nil: null }), (consentText, error, refundText, privacyText, kind, displayName) => {
			const data = { locale: 'en' as const, kind, displayName, consentText, marketingText: '', refundText, privacyText };
			const body = withoutHtmlComments(render(Page, { props: { data, form: error === null ? null : { error } } as never }).body);
			const label = body.match(/<input type="checkbox" name="consent"[^>]*\/?>\s*<span[^>]*>(.*?)<\/span>/s);
			expect(label?.[1].split(/<[^>]*>/).join('')).toBe(consentText);
			expect(body).not.toMatch(/<input[^>]*name="consent"[^>]*checked/);
			// English-only: its legal sentence is logged verbatim, so no language selector.
			expect(body).not.toContain('action="/api/locale"');
			expect(body.match(/role="alert"[^>]*>([^<]*)</)?.[1] ?? null).toBe(error);
			expect(body).toContain(refundText);
			expect(body).toContain(privacyText);
			// A new sign-up is greeted by name and creates an account; a returning user accepts.
			expect(body).toContain(t('en', kind === 'new' ? 'createAccount' : 'acceptContinue'));
			expect(body).not.toContain(t('en', kind === 'new' ? 'acceptContinue' : 'createAccount'));
			const heading = body.match(/<h1[^>]*>(.*?)<\/h1>/s)?.[1];
			const greeting = kind === 'new' ? `${t('en', 'almostThere')}${displayName ? `, ${displayName}` : ''}` : t('en', 'updatedTerms');
			expect(heading).toBe(greeting);
		})
	);
});

const OTHER: SessionUser = { ...TEST_OWNER, id: 'user-b', email: 'b@example.com' };
const PEOPLE = { 'user-1': TEST_OWNER as SessionUser, 'user-b': OTHER };

const nameArb = fc.stringMatching(/^[a-z]{1,8}$/);
const parkedArb: fc.Arbitrary<PendingConsent | null> = fc.oneof(
	fc.constant(null),
	fc.record({
		kind: fc.constant('new' as const),
		sub: fc.oneof(fc.constant('sub-1'), nameArb.map((name) => `new-${name}`)),
		email: nameArb.map((name) => `${name}@example.com`),
		displayName: nameArb
	}),
	fc.record({ kind: fc.constant('existing' as const), userId: fc.constantFrom('user-1', 'user-b', 'ghost') })
);

const situationArb = fc.record({
	parked: parkedArb,
	urlState: fc.constantFrom('state-a', 'state-a', 'state-a', 'state-b', null),
	signedIn: fc.constantFrom(null, 'user-1' as const, 'user-b' as const),
	consented: fc.boolean(),
	ownerExists: fc.boolean()
});
type Situation = typeof situationArb extends fc.Arbitrary<infer S> ? S : never;

/** Seeds the accounts and cookies of a situation and says which parked identity its request reaches. */
async function arrange({ parked, urlState, signedIn, consented, ownerExists }: Situation) {
	Object.assign(mocks.env, {
		APP_URL: 'http://localhost:5173',
		ENCRYPTION_KEY: 'test-encryption-key',
		MODERATY_DEPLOYMENT: 'official-hosted'
	});
	await wipeTables(TABLES);
	vi.mocked(createSession).mockReset();
	if (ownerExists || signedIn === 'user-1') {
		await testDb()
			.db.insert(users)
			.values({ id: 'user-1', googleSub: 'sub-1', email: TEST_OWNER.email, displayName: 'One' });
	}
	if (signedIn === 'user-b') await seedUser('user-b');
	if (signedIn && consented) await seedConsent(signedIn, undefined, LEGAL_VERSION);
	const cookies = makeCookies();
	if (parked) parkPendingConsent(cookies as never, 'state-a', parked);
	const url = new URL('http://localhost/consent');
	if (urlState) url.searchParams.set('state', urlState);
	const user = signedIn ? PEOPLE[signedIn] : null;
	const pending = urlState === 'state-a' ? parked : null;
	// A parked identity belongs to whoever Google parked it for, never to another signed-in person.
	const someoneElses = pending !== null && user !== null && (pending.kind === 'new' || user.id !== pending.userId);
	return { cookies, url, user, pending, someoneElses };
}

type Outcome = { status: number; location?: string; data?: { error?: string } };

const settled = (run: () => unknown) =>
	Promise.resolve()
		.then(run)
		.catch((thrown: unknown) => thrown) as Promise<unknown>;

test('the page is only shown to the person the consent is for, with the sentence that will be logged', async () => {
	await fc.assert(
		fc.asyncProperty(situationArb, fc.boolean(), async (situation, tampered) => {
			const { cookies, url, user, pending: reachable } = await arrange(situation);
			if (tampered) cookies.set(PENDING_CONSENT_COOKIE, 'forged-ciphertext', {});
			const pending = tampered ? null : reachable;
			const someoneElses = pending !== null && user !== null && (pending.kind === 'new' || user.id !== pending.userId);
			const written = cookies.setCalls.length;

			const result = await settled(() => load({ cookies, url, locals: { user } } as never));

			expect(cookies.setCalls).toHaveLength(written);
			if (someoneElses) return void expect(result).toMatchObject({ status: 400, body: { message: expect.stringMatching(/\S/) } });
			if (!pending && !user) return void expect(result).toMatchObject({ status: 302, location: '/login' });
			if (!pending && situation.consented) {
				return void expect(result).toMatchObject({ status: 302, location: '/dashboard' });
			}
			const { consentText, marketingText, refundText, privacyText, ...who } = result as Record<string, unknown>;
			expect(who).toEqual({ kind: pending?.kind ?? 'existing', displayName: pending?.kind === 'new' ? pending.displayName : null });
			expect([consentText, marketingText, refundText, privacyText]).toEqual([CONSENT_CHECKBOX_TEXT, MARKETING_CHECKBOX_TEXT, REFUND_NOTICE_TEXT, PRIVACY_NOTICE_TEXT]);
			const body = withoutHtmlComments(
				render(Page, { props: { data: { ...(result as object), locale: 'en' }, form: null } as never }).body
			);
			const label = body.match(/<input type="checkbox" name="consent"[^>]*\/?>\s*<span[^>]*>(.*?)<\/span>/s)![1];
			expect(label.split(/<[^>]*>/).join('')).toBe(CONSENT_CHECKBOX_TEXT);
			expect([...label.matchAll(/href="([^"]*)"/g)].map((link) => link[1])).toEqual(['/terms', '/privacy', '/dpa']);
		}),
		{ numRuns: 200 }
	);
});

const rows = async () => {
	const { db } = testDb();
	return {
		users: await db.select().from(users).all(),
		consents: await db.select().from(consents).all(),
		sessions: await db.select().from(sessions).all(),
		organizations: await db.select().from(organizations).all(),
		memberships: await db.select().from(memberships).all(),
		channels: await db.select().from(channels).all(),
		welcomeEmails: await db.select().from(welcomeEmails).all(),
		signupAlerts: await db.select().from(signupAlerts).all()
	};
};

test('consent is recorded, and an account or session made, only for a verified identity that ticked the box', async () => {
	const submissionArb = fc.record({
		consent: fc.constantFrom('on', 'on', 'on', 'off', undefined),
		marketing: fc.constantFrom('on', 'off', undefined),
		agent: fc.option(nameArb, { nil: undefined }),
		ip: fc.ipV4(),
		hosted: fc.boolean(),
		orphan: fc.boolean(),
		sessionFails: fc.boolean()
	});
	await fc.assert(
		fc.asyncProperty(situationArb, submissionArb, async (situation, sent) => {
			const { cookies, url, user, pending, someoneElses } = await arrange(situation);
			if (!sent.hosted) mocks.env.MODERATY_DEPLOYMENT = 'self-hosted';
			const bystander: PendingConsent = { kind: 'existing', userId: 'another-tab' };
			parkPendingConsent(cookies as never, 'state-c', bystander);
			if (sent.orphan) {
				await testDb().db.insert(channels).values({ id: 'UC', title: 'Old', refreshTokenEnc: 'enc' });
			}
			const before = await rows();
			const written = cookies.setCalls.length;
			const submit = () =>
				settled(() => {
					const form = new FormData();
					if (sent.consent !== undefined) form.set('consent', sent.consent);
					if (sent.marketing !== undefined) form.set('marketing', sent.marketing);
					const headers: Record<string, string> = sent.agent ? { 'user-agent': sent.agent } : {};
					return actions.default({
						cookies,
						url,
						locals: { user },
						request: new Request(url, { method: 'POST', body: form, headers }),
						getClientAddress: () => sent.ip
					} as never);
				}) as Promise<Outcome>;
			const untouched = async () => {
				expect(await rows()).toEqual(before);
				expect(cookies.setCalls).toHaveLength(written);
			};

			const account = pending?.kind === 'existing' ? before.users.find((row) => row.id === pending.userId) : undefined;
			const refused =
				(!pending && !user) ||
				someoneElses ||
				sent.consent !== 'on' ||
				(pending?.kind === 'existing' && !account);
			const signsIn = !refused && pending !== null;
			if (sent.sessionFails && signsIn) {
				vi.mocked(createSession).mockRejectedValueOnce(new Error('sessions table unavailable'));
				// One unit of work: a failed session leaves no half-made account, and the same form retries.
				expect(await submit()).toBeInstanceOf(Error);
				await untouched();
			}

			const result = await submit();

			if (refused) {
				expect(result.status).toBe(400);
				expect(result.data?.error).toBeTruthy();
				await untouched();
			} else if (!pending && situation.consented) {
				expect(result).toMatchObject({ status: 302, location: '/dashboard' });
				await untouched();
			} else {
				expect(result).toMatchObject({ status: 302, location: '/dashboard' });

				const after = await rows();
				const existed = pending?.kind === 'new' && before.users.some((row) => row.googleSub === pending.sub);
				const person = !pending
					? after.users.find((row) => row.id === user!.id)!
					: pending.kind === 'new'
						? after.users.find((row) => row.googleSub === pending.sub)!
						: account!;
				const added = after.consents.filter((row) => !before.consents.some((old) => old.id === row.id));
				expect(added).toMatchObject([
					{
						userId: person.id,
						email: !pending ? user!.email : pending.kind === 'new' ? pending.email : person.email,
						docVersion: LEGAL_VERSION,
						checkboxText: CONSENT_CHECKBOX_TEXT,
						ip: sent.ip,
						userAgent: sent.agent ?? '',
						marketingOptIn: sent.marketing === 'on' ? 1 : 0
					}
				]);
				const created = pending?.kind === 'new' && !existed;
				if (pending?.kind === 'new' && !existed) {
					// The account and its own team are made from the identity Google verified.
					expect(person).toMatchObject({ email: pending.email, displayName: pending.displayName, plan: 'free' });
					expect(after.organizations.find((org) => org.personalFor === person.id)).toMatchObject({ name: pending.displayName, plan: 'free' });
					expect(after.welcomeEmails.map((row) => row.acceptedAt)).toEqual(sent.hosted ? [null] : []);
					expect(after.signupAlerts.map((row) => [row.claim, row.sentAt])).toEqual(sent.hosted ? [[null, null]] : []);
				}
				expect(after.users).toHaveLength(before.users.length + (created ? 1 : 0));
				expect(after.welcomeEmails.map((row) => [row.userId, row.campaign, row.state, row.source])).toEqual(
					created && sent.hosted ? [[person.id, 'hosted-signup-welcome', 'queued', 'signup']] : []
				);
				expect(after.signupAlerts.map((row) => row.userId)).toEqual(created && sent.hosted ? [person.id] : []);

				if (!pending) {
					// Signed in already: the live session carries on and no new one is issued.
					expect(after.sessions).toEqual(before.sessions);
					expect(cookies.setCalls).toHaveLength(written);
				} else {
					expect(after.sessions).toMatchObject([{ userId: person.id }]);
					const [session] = after.sessions;
					expect(cookies.setCalls.find((call) => call.name === SESSION_COOKIE)).toEqual({
						name: SESSION_COOKIE,
						value: session.id,
						opts: { path: '/', httpOnly: true, sameSite: 'lax', secure: false, expires: new Date(session.expiresAt) }
					});
					// This flow is spent; another tab's parked identity is not.
					expect(readPendingConsent(cookies as never, 'state-a')).toBeNull();
					expect(readPendingConsent(cookies as never, 'state-c')).toEqual(bystander);

					if (pending.kind === 'new') {
						const own = after.organizations.find((org) => org.personalFor === person.id)!;
						expect(after.memberships).toMatchObject([{ userId: person.id, orgId: own.id, role: 'owner' }]);
						expect((await getSessionUser(session.id))?.user).toMatchObject({ id: person.id, orgId: own.id, orgRole: 'owner' });
						// Channels from before accounts go to the very first person, once.
						const claims = sent.orphan && after.users.length === 1;
						expect(after.channels.map((row) => [row.userId, row.orgId])).toEqual(
							sent.orphan ? [claims ? [person.id, own.id] : [null, null]] : []
						);
					}
				}
			}
		}),
		{ numRuns: 400 }
	);
});

test('overlapping sign-ups by one person make one account, one welcome and one alert', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (tabs) => {
			await arrange({ parked: null, urlState: null, signedIn: null, consented: false, ownerExists: false });
			const submit = (state: string) => {
				const cookies = makeCookies();
				parkPendingConsent(cookies as never, state, {
					kind: 'new',
					sub: 'sub',
					email: 'one@example.com',
					displayName: 'One'
				});
				const form = new FormData();
				form.set('consent', 'on');
				const url = new URL(`http://localhost/consent?state=${state}`);
				return settled(() =>
					actions.default({
						cookies,
						url,
						request: new Request(url, { method: 'POST', body: form }),
						getClientAddress: () => '203.0.113.7'
					} as never)
				);
			};

			const results = await Promise.all(Array.from({ length: tabs }, (_, i) => submit(`tab-${i}`)));
			expect(results).toContainEqual(expect.objectContaining({ status: 302 }));
			// SQLite may refuse a writer that collides; its parked identity retries.
			await submit('retry');

			const after = await rows();
			expect(after.users).toHaveLength(1);
			expect(after.organizations).toHaveLength(1);
			expect(after.welcomeEmails).toHaveLength(1);
			expect(after.signupAlerts).toHaveLength(1);
		}),
		{ numRuns: 100 }
	);
});
