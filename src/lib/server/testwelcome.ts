// Test helper: accounts in every state the welcome e-mail can find them in. Test-only.
// Import it after ./testdb, which replaces the real database.
import fc from 'fast-check';

import { testDb } from './testdb';
import { users, welcomeCampaigns, welcomeEmails } from './db/schema';
import { WELCOME_CAMPAIGN } from './welcomeEnrollment';

export const WELCOME_TABLES = ['users', 'organizations', 'memberships', 'channels', 'welcome_emails', 'welcome_campaigns', 'welcome_discovery'];
export const HOSTED = { MODERATY_DEPLOYMENT: 'official-hosted', WELCOME_EMAIL_ENABLED: undefined, APP_URL: 'https://moderaty.com', DRY_RUN: 'false' };
/** Settings under which nothing may be enrolled or sent. */
export const SWITCHED_OFF = [{ WELCOME_EMAIL_ENABLED: 'false' }, { MODERATY_DEPLOYMENT: 'self-hosted' }, { MODERATY_DEPLOYMENT: undefined }, { DRY_RUN: 'true' }, { DRY_RUN: undefined }, { DRY_RUN: '' }];

type Welcome = typeof welcomeEmails.$inferInsert;
export const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

/** Accounts that were never welcomed, and may be. */
const OPEN = {
	'no record': undefined,
	'historical_unknown': { state: 'historical_unknown' },
	'never_sent': { state: 'never_sent', source: 'never_sent' },
	'no cohort noted': { state: 'historical_unknown', cohort: '' },
	'hosted': { state: 'never_sent', source: 'never_sent', cohort: 'official-hosted' }
} satisfies Record<string, Partial<Welcome> | undefined>;
/** Accounts whose record must stay exactly as it is. */
const CLOSED = {
	...Object.fromEntries(['queued', 'claimed', 'in_flight', 'accepted', 'retryable_failure', 'permanent_failure', 'suppressed', 'ambiguous'].map((state) => [state, { state }])),
	'marked accepted': { state: 'historical_unknown', acceptedAt: '2026-01-01T00:00:00.000Z' },
	'marked suppressed': { state: 'never_sent', suppressionReason: 'operator' },
	'self-hosted': { state: 'historical_unknown', cohort: 'self-hosted' }
} satisfies Record<string, Partial<Welcome>>;
const RECORDS: Record<string, Partial<Welcome> | undefined> = { ...OPEN, ...CLOSED };
const LOST = { deleted: { googleSub: 'deleted:', email: '[deleted]' }, unreachable: { email: 'nobody' } };

export const openKindArb = fc.constantFrom(...Object.keys(OPEN));
export const closedKindArb = fc.constantFrom(...Object.keys(CLOSED));
/** Any account: open, closed, deleted, or with an address no mail can reach. */
export const kindArb = fc.oneof(openKindArb, closedKindArb, fc.constantFrom('deleted', 'unreachable'));
export const isOpen = (kind: string) => kind in OPEN;

/** Writes accounts of these kinds, each with the record its kind stands for. */
export async function seedAccounts(accounts: { id: string; kind: string }[]): Promise<void> {
	if (!accounts.length) return;
	await testDb().db.insert(users).values(accounts.map(({ id, kind }) => {
		const lost = LOST[kind as keyof typeof LOST] as { googleSub?: string; email: string } | undefined;
		return { id, displayName: id, email: lost?.email ?? `${id}@example.com`, googleSub: `${lost?.googleSub ?? 'sub-'}${id}` };
	}));
	const rows = accounts.flatMap(({ id, kind }) => (RECORDS[kind] ? [record(id, RECORDS[kind])] : []));
	if (rows.length) await testDb().db.insert(welcomeEmails).values(rows);
}

const record = (userId: string, values: Partial<Welcome>): Welcome => ({
	userId,
	campaign: WELCOME_CAMPAIGN,
	templateVersion: 1,
	state: 'queued',
	source: 'historical_unknown',
	messageId: `<before-${userId}@moderaty.com>`,
	...values
});

/** Stops or allows sending for the whole campaign until `at`. */
export const paceCampaign = (at: string) => testDb().db.insert(welcomeCampaigns).values({ campaign: WELCOME_CAMPAIGN, nextAttemptAt: at })
	.onConflictDoUpdate({ target: welcomeCampaigns.campaign, set: { nextAttemptAt: at } });

/** Every welcome record, by account. */
export const welcomes = async () => new Map((await testDb().db.select().from(welcomeEmails).orderBy(welcomeEmails.userId).all()).map((row) => [row.userId, row]));
