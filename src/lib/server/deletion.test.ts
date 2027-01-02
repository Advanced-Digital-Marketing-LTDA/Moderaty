import fc from 'fast-check';
import { eq, getTableName, type Table } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	customersDel: vi.fn(),
	customersUpdate: vi.fn(),
	subscriptionsList: vi.fn(),
	subscriptionsCancel: vi.fn()
}));

vi.mock('$lib/server/stripe/client', () => ({
	getStripe: () => ({
		customers: { del: mocks.customersDel, update: mocks.customersUpdate },
		subscriptions: { list: mocks.subscriptionsList, cancel: mocks.subscriptionsCancel }
	})
}));

vi.mock('$env/dynamic/private', () => ({ env: { ENCRYPTION_KEY: 'deletion-test-key' } }));

import { encrypt } from './crypto';
import { seedConsent, seedUser, setupTestDb, testDb, wipeTables } from './testdb';
import {
	auditLog,
	channelAllowedHandles,
	channels,
	comments,
	consents,
	creditTransactions,
	feedbackDigests,
	feedbackFindings,
	feedbackHistoryComments,
	findingEvidence,
	googleRevocationOutbox,
	invites,
	memberships,
	moderationActions,
	organizations,
	rules,
	sessions,
	stripeAutoTopupRecoveries,
	stripeDeletionOutbox,
	stripeLifetimeEntitlements,
	stripeLifetimeSlots,
	stripeRefundObservations,
	stripeScrubOutbox,
	stripeSubscriptionPeriods,
	users,
	welcomeEmails
} from './db/schema';
import {
	AUDIT_HANDLE_RETENTION_MS,
	CONSENT_EMAIL_RETENTION_MS,
	WIPED_REFRESH_TOKEN,
	auditHandleCutoffIso,
	consentEmailCutoffIso,
	deleteChannelRecords,
	deleteUserRecords,
	nullExpiredConsentEmails,
	nullExpiredHandles,
	retryGoogleRevocations,
	retryStripeCustomerDeletions,
	retryStripeCustomerScrubs,
	revokeChannelGrants
} from './deletion';

const TABLES = [
	moderationActions,
	comments,
	auditLog,
	channelAllowedHandles,
	rules,
	findingEvidence,
	feedbackFindings,
	feedbackDigests,
	feedbackHistoryComments,
	channels,
	sessions,
	welcomeEmails,
	consents,
	invites,
	memberships,
	creditTransactions,
	stripeSubscriptionPeriods,
	stripeLifetimeEntitlements,
	stripeLifetimeSlots,
	stripeAutoTopupRecoveries,
	stripeRefundObservations,
	stripeDeletionOutbox,
	stripeScrubOutbox,
	googleRevocationOutbox,
	organizations,
	users
].map((table) => getTableName(table as Table));
setupTestDb(TABLES);

const db = () => testDb().db;
const NOW = '2026-01-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const iso = (ms: number) => new Date(ms).toISOString();

let logged: ReturnType<typeof vi.spyOn>;
let informed: ReturnType<typeof vi.spyOn>;
afterEach(() => {
	vi.restoreAllMocks();
});

/** An empty database, fresh mocks, the real clock and quiet, recorded logs. */
async function reset() {
	vi.restoreAllMocks();
	await wipeTables(TABLES);
	for (const mock of Object.values(mocks)) mock.mockReset();
	logged = vi.spyOn(console, 'error').mockImplementation(() => {});
	informed = vi.spyOn(console, 'info').mockImplementation(() => {});
}

const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => call.map(String).join(' '));
/** The error reports that name this customer or channel. */
const reports = (id: string) => {
	const named = logged.mock.calls.filter((call: unknown[]) => new RegExp(`\\b${id}\\b`).test(call.map(String).join(' ')));
	// A report says what happened, not only whom it happened to.
	for (const [said] of named) expect(String(said)).toMatch(/\S/);
	return lines({ mock: { calls: named } });
};

async function addOrg(id: string, values: Partial<typeof organizations.$inferInsert> = {}) {
	await db().insert(organizations).values({ id, name: id, ...values });
}
async function addMember(userId: string, orgId: string, role = 'member', createdAt = NOW) {
	await db().insert(memberships).values({ userId, orgId, role, createdAt });
}
async function addChannel(id: string, orgId: string, userId: string | null, refreshTokenEnc = `enc-${id}`) {
	await db().insert(channels).values({ id, orgId, userId, title: id, refreshTokenEnc });
}

/** One row of every table a channel owns, each labelled with that channel. */
async function addChannelRows(channelId: string, key: string) {
	await db().insert(channelAllowedHandles).values({ channelId, handle: `@${key}` });
	await db().insert(comments).values({ id: `c-${key}`, channelId, text: 'text', publishedAt: NOW, status: 'approved', decidedBy: 'ai' });
	await db().insert(moderationActions).values({ commentId: `c-${key}`, channelId, action: 'delete', reason: 'reason', state: 'completed' });
	await db().insert(auditLog).values({ channelId, commentId: `c-${key}`, action: 'delete', reason: 'reason', actor: 'system' });
	await db().insert(rules).values({ channelId, type: 'keyword', pattern: key, action: 'delete' });
	await db().insert(feedbackHistoryComments).values({ id: `h-${key}`, channelId, text: 'text', publishedAt: NOW });
	const [digest] = await db()
		.insert(feedbackDigests)
		.values({ channelId, windowStart: NOW, windowEnd: FUTURE, status: 'complete' })
		.returning();
	const [finding] = await db()
		.insert(feedbackFindings)
		.values({ digestId: digest.id, category: 'question', summary: channelId, supporterCount: 1 })
		.returning();
	await db().insert(findingEvidence).values({ findingId: finding.id, commentId: `c-${key}`, sanitizedExcerpt: channelId });
}

/** Which channel every channel-owned row belongs to, table by table. */
async function channelRows() {
	const owner = async <T>(rows: Promise<T[]>, of: (row: T) => string) => (await rows).map(of).sort();
	return {
		channels: await owner(db().select().from(channels).all(), (row) => row.id),
		handles: await owner(db().select().from(channelAllowedHandles).all(), (row) => row.channelId),
		comments: await owner(db().select().from(comments).all(), (row) => row.channelId),
		actions: await owner(db().select().from(moderationActions).all(), (row) => row.channelId),
		audit: await owner(db().select().from(auditLog).all(), (row) => row.channelId),
		rules: await owner(db().select().from(rules).all(), (row) => row.channelId),
		history: await owner(db().select().from(feedbackHistoryComments).all(), (row) => row.channelId),
		digests: await owner(db().select().from(feedbackDigests).all(), (row) => row.channelId),
		findings: await owner(db().select().from(feedbackFindings).all(), (row) => row.summary),
		evidence: await owner(db().select().from(findingEvidence).all(), (row) => row.sanitizedExcerpt)
	};
}

test('deleting channels removes exactly their rows, and nothing if one has moved to another team', async () => {
	const channelArb = fc.record({ org: fc.constantFrom('a', 'b'), picked: fc.boolean(), rows: fc.nat(2) });
	await fc.assert(
		fc.asyncProperty(
			fc.array(channelArb, { minLength: 1, maxLength: 4 }),
			fc.constantFrom(undefined, 'a', 'b'),
			async (specs, expectedOrgId) => {
				await reset();
				await addOrg('a');
				await addOrg('b');
				for (const [i, spec] of specs.entries()) {
					await addChannel(`UC${i}`, spec.org, null);
					for (let row = 0; row < spec.rows; row += 1) await addChannelRows(`UC${i}`, `${i}-${row}`);
				}
				const picked = specs.flatMap((spec, i) => (spec.picked ? [`UC${i}`] : []));
				const moved = expectedOrgId !== undefined && specs.some((spec) => spec.picked && spec.org !== expectedOrgId);
				const before = await channelRows();

				const run = db().transaction((tx) => deleteChannelRecords(tx, picked, expectedOrgId ? { expectedOrgId } : undefined));

				if (moved) {
					await expect(run).rejects.toThrow('tenancy changed');
					expect(await channelRows()).toEqual(before);
				} else {
					await run;
					const kept = Object.fromEntries(
						Object.entries(before).map(([table, owners]) => [table, owners.filter((id) => !picked.includes(id))])
					);
					expect(await channelRows()).toEqual(kept);
				}
			}
		),
		{ numRuns: 120 }
	);
});

const teamArb = fc.record({
	/** Channels in the team, and whether the departing person connected each. */
	channels: fc.array(fc.boolean(), { maxLength: 2 }),
	customer: fc.boolean(),
	/** Which payment records exist, and whether each one's refund note already names the team. */
	credit: fc.option(fc.boolean(), { nil: null, freq: 3 }),
	subscription: fc.option(fc.boolean(), { nil: null, freq: 3 }),
	lifetime: fc.option(fc.boolean(), { nil: null, freq: 3 })
});

type Team = typeof teamArb extends fc.Arbitrary<infer T> ? T : never;

let lifetimeSlot = 0;

async function addTeam(orgId: string, spec: Team, departing: string, other: string) {
	await addOrg(orgId, { stripeCustomerId: spec.customer ? `cus_${orgId}` : null });
	for (const [i, connected] of spec.channels.entries()) {
		await addChannel(`UC-${orgId}-${i}`, orgId, connected ? departing : other);
		await addChannelRows(`UC-${orgId}-${i}`, `${orgId}-${i}`);
	}
	const observe = async (source: string, named: boolean) =>
		db()
			.insert(stripeRefundObservations)
			.values({ chargeId: `ch_${source}_${orgId}`, refundedAmountCents: 1, occurredAt: NOW, orgId: named ? orgId : null });
	if (spec.credit !== null) {
		await db().insert(creditTransactions).values({ orgId, delta: 1, reason: 'purchase', refType: 'checkout_session', refId: `cs_${orgId}`, chargeId: `ch_credit_${orgId}` });
		await observe('credit', spec.credit);
	}
	if (spec.subscription !== null) {
		await db().insert(stripeSubscriptionPeriods).values({ orgId, subscriptionId: `sub_${orgId}`, invoiceId: `in_${orgId}`, periodKey: 'key', periodStart: NOW, periodEnd: FUTURE, chargeId: `ch_subscription_${orgId}` });
		await observe('subscription', spec.subscription);
	}
	if (spec.lifetime !== null) {
		lifetimeSlot += 1;
		const [entitlement] = await db()
			.insert(stripeLifetimeEntitlements)
			.values({ orgId, slot: lifetimeSlot, checkoutSessionId: `cs_life_${orgId}`, chargeId: `ch_lifetime_${orgId}` })
			.returning();
		await db().update(stripeLifetimeSlots).set({ activeOrgId: orgId, activeEntitlementId: entitlement.id }).where(eq(stripeLifetimeSlots.slot, lifetimeSlot));
		await observe('lifetime', spec.lifetime);
	}
}

const accountState = async () => ({
	users: await db().select().from(users).orderBy(users.id).all(),
	organizations: (await db().select().from(organizations).all()).map((row) => row.id).sort(),
	memberships: (await db().select().from(memberships).all()).map((row) => `${row.userId} in ${row.orgId}`).sort(),
	invites: (await db().select().from(invites).all()).map((row) => row.token).sort(),
	sessions: (await db().select().from(sessions).all()).map((row) => row.userId).sort(),
	welcomes: (await db().select().from(welcomeEmails).all()).map((row) => row.userId).sort(),
	credits: (await db().select().from(creditTransactions).all()).map((row) => row.orgId).sort(),
	subscriptions: (await db().select().from(stripeSubscriptionPeriods).all()).map((row) => row.orgId).sort(),
	lifetimes: (await db().select().from(stripeLifetimeEntitlements).all()).map((row) => row.orgId).sort(),
	observations: (await db().select().from(stripeRefundObservations).all()).map((row) => row.chargeId).sort(),
	slots: (await db().select().from(stripeLifetimeSlots).all()).flatMap((row) => (row.activeOrgId || row.activeEntitlementId ? [row.activeOrgId] : [])).sort(),
	channels: (await db().select().from(channels).orderBy(channels.id).all()).map((row) => ({ id: row.id, userId: row.userId, token: row.refreshTokenEnc }))
});

test('deleting an account erases its own teams with their money and feedback records, and leaves the rest', async () => {
	await fc.assert(
		fc.asyncProperty(
			teamArb,
			fc.option(teamArb, { nil: null }),
			fc.option(teamArb, { nil: null }),
			teamArb,
			async (personal, solo, shared, bystander) => {
				await reset();
				lifetimeSlot = 0;
				await seedUser('gone');
				await seedUser('stays');
				const teams: [string, Team, string, string[]][] = [['personal-gone', personal, 'gone', ['gone']]];
				if (solo) teams.push(['solo', solo, 'gone', ['gone']]);
				if (shared) teams.push(['shared', shared, 'gone', ['gone', 'stays']]);
				teams.push(['personal-stays', bystander, 'stays', ['stays']]);
				for (const [orgId, spec, connector, members] of teams) {
					// Channels in the departing person's own teams have no one else to connect them.
					await addTeam(orgId, spec, members.includes('gone') ? 'gone' : 'nobody', members.includes('stays') ? 'stays' : connector);
					if (orgId.startsWith('personal-')) await db().update(organizations).set({ personalFor: connector }).where(eq(organizations.id, orgId));
					for (const userId of members) {
						await addMember(userId, orgId, 'owner');
						await db().insert(invites).values({ token: `${userId} to ${orgId}`, orgId, role: 'member', createdBy: userId, expiresAt: FUTURE });
					}
				}
				for (const userId of ['gone', 'stays']) {
					await db().insert(sessions).values({ id: `session-${userId}`, userId, expiresAt: FUTURE });
					await db().insert(welcomeEmails).values({ userId, campaign: 'welcome', templateVersion: 1, state: 'queued', source: 'signup', messageId: userId });
				}
				await db().insert(stripeRefundObservations).values({ chargeId: 'ch_unlinked', refundedAmountCents: 1, occurredAt: NOW, orgId: null });
				await seedConsent('gone');
				const dissolved = new Set<string>(teams.map(([orgId]) => orgId).filter((orgId) => orgId === 'personal-gone' || orgId === 'solo'));
				const before = await accountState();
				const rowsBefore = await channelRows();
				const consentBefore = await db().select().from(consents).all();
				const erasedChannel = (id: string) => [...dissolved].some((orgId) => id.startsWith(`UC-${orgId}-`));
				const captured = before.channels.filter((channel) => erasedChannel(channel.id) || channel.userId === 'gone');

				const grants = await deleteUserRecords('gone');

				const outbox = await db().select().from(googleRevocationOutbox).all();
				const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
				expect(grants.sort(byId)).toEqual(
					captured.map((channel) => ({ id: channel.id, refreshTokenEnc: channel.token, outboxId: outbox.find((row) => row.channelId === channel.id)?.id }))
				);
				expect(outbox.map((row) => [row.channelId, row.refreshTokenEnc, row.attempts]).sort()).toEqual(
					captured.map((channel) => [channel.id, channel.token, 0]).sort()
				);
				const keeps = (orgId: string) => !dissolved.has(orgId);
				const chargeOrg = (chargeId: string) => chargeId.split('_').at(-1)!;
				expect(await accountState()).toEqual({
					users: before.users.map((row) => (row.id === 'gone' ? { ...row, googleSub: 'deleted:gone', email: '[deleted]', displayName: '[deleted]' } : row)),
					organizations: before.organizations.filter(keeps),
					memberships: before.memberships.filter((row) => !row.startsWith('gone ') && keeps(row.split(' in ')[1])),
					invites: before.invites.filter((token) => !token.startsWith('gone ') && keeps(token.split(' to ')[1])),
					sessions: ['stays'],
					welcomes: ['stays'],
					credits: before.credits.filter(keeps),
					subscriptions: before.subscriptions.filter(keeps),
					lifetimes: before.lifetimes.filter(keeps),
					observations: before.observations.filter((chargeId) => keeps(chargeOrg(chargeId))),
					slots: before.slots.filter((orgId) => keeps(orgId!)),
					channels: before.channels
						.filter((channel) => !erasedChannel(channel.id))
						.map((channel) => (channel.userId === 'gone' ? { id: channel.id, userId: null, token: WIPED_REFRESH_TOKEN } : channel))
				});
				const rowsKept = Object.fromEntries(
					Object.entries(rowsBefore).map(([table, owners]) => [table, owners.filter((id) => !erasedChannel(id))])
				);
				expect(await channelRows()).toEqual(rowsKept);
				expect(await db().select().from(consents).all()).toEqual(consentBefore);

				// The Google identity is free to sign up again; the old account cannot be deleted twice.
				await db().insert(users).values({ id: 'again', googleSub: 'sub-gone', email: 'gone@example.com', displayName: 'again' });
				const after = await accountState();
				for (const id of ['gone', 'never-existed']) await expect(deleteUserRecords(id)).rejects.toThrow('not found or already deleted');
				expect(await accountState()).toEqual(after);
			}
		),
		{ numRuns: 100 }
	);
});

test('the personal team is only erased when its one member is the person leaving', async () => {
	await fc.assert(
		fc.asyncProperty(fc.subarray(['gone', 'other', 'third']), async (members) => {
			await reset();
			for (const id of ['gone', 'other', 'third']) await seedUser(id);
			await addOrg('mine', { personalFor: 'gone' });
			for (const userId of members) await addMember(userId, 'mine', 'owner');
			await addChannel('UC-mine', 'mine', 'gone');
			const before = await accountState();

			const run = deleteUserRecords('gone');

			if (members.length === 1 && members[0] === 'gone') {
				await run;
				expect((await accountState()).organizations).toEqual([]);
			} else {
				await expect(run).rejects.toThrow('personal organization has other members');
				expect(await accountState()).toEqual(before);
				expect(lines(logged)).toContainEqual(expect.stringContaining(`gone's personal org membership is inconsistent (${members.length} rows)`));
			}
		}),
		{ numRuns: 100 }
	);
});

const ROLES = ['owner', 'admin', 'member'] as const;

test('a shared team is never left ownerless, and a deletion that fails changes nothing', async () => {
	const othersArb = fc.uniqueArray(
		fc.record({
			id: fc.constantFrom('ann', 'bob', 'cat', 'dee', 'eve'),
			role: fc.constantFrom(...ROLES),
			joined: fc.constantFrom('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')
		}),
		{ minLength: 1, maxLength: 5, selector: (member) => member.id }
	);
	const faultArb = fc.constantFrom('none', 'none', 'none', 'vetoed', 'tombstone fails', 'promotion lost', 'grant dropped');
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...ROLES), othersArb, faultArb, async (role, others, fault) => {
			await reset();
			await seedUser('gone');
			await addOrg('team');
			for (const other of others) {
				await seedUser(other.id);
				await addMember(other.id, 'team', other.role, other.joined);
			}
			await addMember('gone', 'team', role);
			await addChannel('UC-team', 'team', 'gone');
			const promotes = role === 'owner' && !others.some((other) => other.role === 'owner');
			const ranked = [...others].sort((a, b) => a.joined.localeCompare(b.joined) || a.id.localeCompare(b.id));
			const successor = ranked.find((other) => other.role === 'admin') ?? ranked[0];
			const roles = async () =>
				Object.fromEntries((await db().select().from(memberships).all()).map((row) => [row.userId, row.role]));
			const before = { roles: await roles(), account: await accountState() };
			const trigger = { 'tombstone fails': 'BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT, \'boom\'); END', 'promotion lost': 'BEFORE UPDATE ON memberships BEGIN SELECT RAISE(IGNORE); END', 'grant dropped': 'BEFORE INSERT ON google_revocation_outbox BEGIN SELECT RAISE(IGNORE); END' }[fault as string];
			if (trigger) await testDb().client.execute(`CREATE TRIGGER fault ${trigger}`);
			const assertDeletable = async () => {
				if (fault === 'vetoed') throw new Error('not deletable');
			};

			const refused = fault === 'vetoed' || fault === 'tombstone fails' || fault === 'grant dropped' || (fault === 'promotion lost' && promotes);
			try {
				const run = deleteUserRecords('gone', { assertDeletable });
				if (refused) {
					await expect(run).rejects.toThrow(/\S/);
					expect({ roles: await roles(), account: await accountState() }).toEqual(before);
					expect(lines(informed)).toEqual([]);
					if (fault === 'promotion lost') expect(lines(logged)).toContainEqual(expect.stringContaining(`successor ${successor.id} vanished from org team`));
				} else {
					await run;
				}
			} finally {
				if (trigger) await testDb().client.execute('DROP TRIGGER fault');
			}

			if (!refused) {
				expect(await roles()).toEqual(Object.fromEntries(others.map((other) => [other.id, promotes && other.id === successor.id ? 'owner' : other.role])));
				expect(lines(informed)).toEqual(promotes ? [expect.stringMatching(new RegExp(`user ${successor.id} to owner of org team `))] : []);
			}
		}),
		{ numRuns: 250 }
	);
});

const SUBSCRIPTION_STATUSES = ['active', 'past_due', 'trialing', 'canceled', 'incomplete_expired'];
const DELETE_FAULTS = ['none', 'none', 'none', 'list fails', 'list: customer gone', 'list: other resource missing', 'list: customer rejected', 'list malformed', 'subscription malformed', 'more than 100', 'cancel fails', 'delete fails', 'delete: customer gone'] as const;

const erasureArb = fc.record({
	fault: fc.constantFrom(...DELETE_FAULTS),
	subscriptions: fc.array(fc.constantFrom(...SUBSCRIPTION_STATUSES), { maxLength: 3 }),
	recovery: fc.constantFrom('none', 'none', 'resolved', 'unresolved'),
	malformed: fc.nat(3)
});

type Erasure = typeof erasureArb extends fc.Arbitrary<infer T> ? T : never;

const liveIds = (customer: string, spec: Erasure) =>
	spec.subscriptions.flatMap((status, i) => (status === 'canceled' || status === 'incomplete_expired' ? [] : [`${customer}_${i}`]));

/** The Stripe calls erasing this customer makes with time to spare, and whether it then counts as erased. */
function erasurePlan(customer: string, spec: Erasure) {
	const list = `list ${customer}`;
	const cancels = liveIds(customer, spec).map((id) => `cancel ${id}`);
	const unresolved = spec.recovery === 'unresolved';
	switch (spec.fault) {
		case 'list: customer gone':
			return { calls: [list], erased: !unresolved };
		case 'list fails':
		case 'list: other resource missing':
		case 'list: customer rejected':
		case 'list malformed':
		case 'more than 100':
			return { calls: [list], erased: false };
		case 'subscription malformed':
			return { calls: [list, ...cancels], erased: false };
		case 'cancel fails':
			if (cancels.length) return { calls: [list, cancels[0]], erased: false };
	}
	if (unresolved) return { calls: [list, ...cancels], erased: false };
	return { calls: [list, ...cancels, `del ${customer}`], erased: spec.fault !== 'delete fails' };
}

/**
 * A Stripe whose answers follow the given faults. Every request takes a second of the mocked clock,
 * and `calls` records what was asked, when, and with which request options.
 */
function stripeWorld(erasures: Map<string, Erasure>, updates = new Map<string, string>()) {
	const world = { clock: Date.now(), calls: [] as { call: string; at: number; options: unknown }[] };
	vi.spyOn(Date, 'now').mockImplementation(() => world.clock);
	const record = (call: string, options: unknown) => {
		world.calls.push({ call, at: world.clock, options });
		world.clock += 1000;
	};
	const missing = (param?: string) => Object.assign(new Error('missing'), { code: 'resource_missing', param });
	mocks.subscriptionsList.mockImplementation(async (params: { customer: string; status: string; limit: number }, options: unknown) => {
		record(`list ${params.customer}`, options);
		expect(params).toMatchObject({ status: 'all', limit: 100 });
		const spec = erasures.get(params.customer)!;
		if (spec.fault === 'list fails') throw new Error('stripe down');
		if (spec.fault === 'list: customer gone') throw missing('customer');
		if (spec.fault === 'list: other resource missing') throw missing('subscription');
		if (spec.fault === 'list: customer rejected') throw Object.assign(new Error('invalid'), { code: 'parameter_invalid', param: 'customer' });
		if (spec.fault === 'list malformed') return [null, { data: null, has_more: false }, { data: [] }, { data: '', has_more: false }][spec.malformed];
		const data: unknown[] = spec.subscriptions.map((status, i) => ({ id: `${params.customer}_${i}`, status }));
		if (spec.fault === 'subscription malformed') data.push([null, { id: 7, status: 'active' }, { id: 'sub' }][spec.malformed % 3]);
		return { data, has_more: spec.fault === 'more than 100' };
	});
	mocks.subscriptionsCancel.mockImplementation(async (id: string, _params: unknown, options: unknown) => {
		record(`cancel ${id}`, options);
		if (erasures.get(id.slice(0, id.lastIndexOf('_')))!.fault === 'cancel fails') throw new Error('stripe down');
	});
	mocks.customersDel.mockImplementation(async (id: string, _params: unknown, options: unknown) => {
		record(`del ${id}`, options);
		const { fault } = erasures.get(id)!;
		if (fault === 'delete fails') throw new Error('stripe down');
		if (fault === 'delete: customer gone') throw missing();
	});
	mocks.customersUpdate.mockImplementation(async (id: string, params: unknown, options: unknown) => {
		record(`update ${id}`, options);
		expect(params).toEqual({ email: '' });
		if (updates.get(id) === 'fails') throw new Error('stripe down');
		if (updates.get(id) === 'gone') throw missing();
	});
	return world;
}

/** Every request is capped to the time left, without SDK retries, and none starts once it is spent. */
function expectBoundedCalls(calls: { at: number; options: unknown }[], deadline: number | undefined) {
	for (const { at, options } of calls) {
		if (deadline === undefined) expect(options).toBeUndefined();
		else {
			expect(at).toBeLessThan(deadline);
			expect(options).toEqual({ timeout: deadline - at, maxNetworkRetries: 0 });
		}
	}
}

async function addRecovery(customer: string, resolved: boolean) {
	await db()
		.insert(stripeAutoTopupRecoveries)
		.values({ orgId: `org-of-${customer}`, customerId: customer, attemptAt: NOW, resolvedAt: resolved ? NOW : null });
}

const budgetArb = fc.option(fc.integer({ min: 0, max: 12 }), { nil: undefined, freq: 2 });

test('deleting an account tells Stripe to erase its customers and unname surviving ones, keeping what failed', async () => {
	const dissolvedArb = fc.record({
		erasure: erasureArb,
		topUp: fc.constantFrom('none', 'none', 'claimed', 'sent', 'unstamped'),
		scrubAlreadyQueued: fc.boolean()
	});
	const survivingArb = fc.record({ answer: fc.constantFrom('ok', 'ok', 'fails'), role: fc.constantFrom(...ROLES), other: fc.constantFrom('owner', 'member') });
	await fc.assert(
		fc.asyncProperty(
			fc.array(dissolvedArb, { maxLength: 2 }),
			fc.array(survivingArb, { maxLength: 2 }),
			budgetArb,
			async (dissolved, surviving, budget) => {
				await reset();
				await seedUser('gone');
				await seedUser('stays');
				const erasures = new Map<string, Erasure>();
				const updates = new Map<string, string>();
				for (const [i, spec] of dissolved.entries()) {
					const customer = `cus_d${i}`;
					// A top-up sent to Stripe, or one that cannot be proved unsent, leaves a payment to chase,
					// which holds the customer back. One only claimed was never sent.
					const chased = spec.topUp === 'sent' || spec.topUp === 'unstamped';
					const erasure: Erasure = chased ? { ...spec.erasure, recovery: 'unresolved' } : spec.erasure;
					erasures.set(customer, erasure);
					await addOrg(`d${i}`, {
						stripeCustomerId: customer,
						autoTopupState: spec.topUp === 'none' ? null : 'in_flight',
						autoTopupAttemptAt: spec.topUp === 'claimed' || spec.topUp === 'sent' ? NOW : null,
						autoTopupLastAttemptAt: spec.topUp === 'none' ? null : NOW,
						autoTopupSubmittedAt: spec.topUp === 'sent' ? NOW : null
					});
					await addMember('gone', `d${i}`, 'owner');
					if (!chased && erasure.recovery !== 'none') await addRecovery(customer, erasure.recovery === 'resolved');
					if (spec.scrubAlreadyQueued) await db().insert(stripeScrubOutbox).values({ customerId: customer, orgId: `d${i}` });
				}
				for (const [i, spec] of surviving.entries()) {
					updates.set(`cus_s${i}`, spec.answer);
					await addOrg(`s${i}`, { stripeCustomerId: `cus_s${i}` });
					await addMember('gone', `s${i}`, spec.role);
					await addMember('stays', `s${i}`, spec.other);
				}
				await addChannel('UC-kept', 'd0-none', 'gone');
				const world = stripeWorld(erasures, updates);
				const deadline = budget === undefined ? undefined : world.clock + budget * 1000;

				const grants = await deleteUserRecords('gone', deadline === undefined ? {} : { deadline });

				// Stripe trouble never costs the caller the grants it has to revoke.
				expect(grants.map((grant) => grant.id)).toEqual(['UC-kept']);
				expectBoundedCalls(world.calls, deadline);
				const made = world.calls.map((entry) => entry.call);
				const deletionRows = (await db().select().from(stripeDeletionOutbox).all()).map((row) => row.customerId);
				const scrubRows = (await db().select().from(stripeScrubOutbox).all()).map((row) => row.customerId);
				const needed = [...updates.keys()].length + [...erasures].reduce((sum, [customer, spec]) => sum + erasurePlan(customer, spec).calls.length, 0);
				const enoughTime = budget === undefined || budget >= needed;
				// Work stops only when the time does.
				expect(made).toHaveLength(Math.min(budget ?? needed, needed));
				for (const [customer, answer] of updates) {
					const scrubbed = made.includes(`update ${customer}`) && answer === 'ok';
					expect(scrubRows.includes(customer)).toBe(!scrubbed);
					if (enoughTime) expect(made).toContain(`update ${customer}`);
					expect(made).not.toContain(`del ${customer}`);
					if (made.includes(`update ${customer}`) && !scrubbed) expect(reports(customer)).not.toEqual([]);
				}
				const deferral = lines(logged).find((line) => line.includes('stays queued in the scrub outbox for')) ?? '';
				for (const [i] of surviving.entries()) {
					expect(new RegExp(`\\bs${i}\\b`).test(deferral)).toBe(!made.includes(`update cus_s${i}`));
				}
				for (const [customer, spec] of erasures) {
					const plan = erasurePlan(customer, spec);
					const mine = made.filter((call) => call.split(' ')[1].startsWith(customer));
					expect(mine).toEqual(plan.calls.slice(0, mine.length));
					const erased = plan.erased && mine.length === plan.calls.length;
					if (enoughTime) expect(mine).toEqual(plan.calls);
					expect(deletionRows.includes(customer)).toBe(!erased);
					if (erased) expect(scrubRows).not.toContain(customer);
					const alreadyGone = (spec.fault === 'list: customer gone' && mine.length > 0) || (spec.fault === 'delete: customer gone' && made.includes(`del ${customer}`));
					if (alreadyGone || (mine.length > 0 && !erased)) expect(reports(customer)).not.toEqual([]);
					const recoveries = await db().select().from(stripeAutoTopupRecoveries).where(eq(stripeAutoTopupRecoveries.customerId, customer)).all();
					expect(recoveries.some((row) => row.resolvedAt === null)).toBe(spec.recovery === 'unresolved');
				}
				const unscrubbed = [...updates.keys()].filter((customer) => !made.includes(`update ${customer}`)).length;
				const unerased = [...erasures.keys()].filter((customer) => !made.includes(`list ${customer}`)).length;
				const deferrals = lines(logged).join('\n');
				expect(deferrals.includes(`anonymization stays queued in the scrub outbox for ${unscrubbed} org(s)`)).toBe(unscrubbed > 0);
				expect(deferrals.includes(`${unerased} Stripe customer erasure(s) stay queued`)).toBe(unerased > 0);
			}
		),
		{ numRuns: 300 }
	);
});

const HOUR = 60 * 60 * 1000;
/** Minutes since the last attempt: never tried, tried within the hour, or due again. */
const lastAttemptArb = fc.oneof(fc.constant(null), fc.integer({ min: 0, max: 59 }), fc.integer({ min: 61, max: 600 }));
const limitArb = fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined, freq: 2 });

/** The rows a bounded retry picks: never tried first, then the longest waiting, skipping the last hour's. */
function dueRows<T extends { last: number | null }>(rows: T[], limit: number | undefined): T[] {
	return rows
		.filter((row) => row.last === null || row.last * 60_000 > HOUR)
		.sort((a, b) => (a.last === null ? (b.last === null ? 0 : -1) : b.last === null ? 1 : b.last - a.last))
		.slice(0, limit ?? 10);
}

test('the customer erasure retry works through due rows within its limit and deadline', async () => {
	const rowArb = fc.record({ last: lastAttemptArb, attempts: fc.nat(3), erasure: erasureArb, scrubQueued: fc.boolean() });
	await fc.assert(
		fc.asyncProperty(fc.array(rowArb, { maxLength: 12 }), limitArb, budgetArb, async (specs, limit, budget) => {
			await reset();
			const rows = specs.map((spec, i) => ({ ...spec, customer: `cus_${i}` }));
			const world = stripeWorld(new Map(rows.map((row) => [row.customer, row.erasure])));
			const start = world.clock;
			for (const row of rows) {
				const lastAttemptAt = row.last === null ? null : iso(start - row.last * 60_000);
				await db().insert(stripeDeletionOutbox).values({ customerId: row.customer, attempts: row.attempts, lastAttemptAt });
				if (row.scrubQueued) await db().insert(stripeScrubOutbox).values({ customerId: row.customer, orgId: 'org' });
				if (row.erasure.recovery !== 'none') await addRecovery(row.customer, row.erasure.recovery === 'resolved');
			}
			const deadline = budget === undefined ? undefined : start + budget * 1000;

			const deleted = await retryStripeCustomerDeletions(limit, deadline);

			const expectedCalls: string[] = [];
			const tried = new Map<string, boolean>();
			for (const row of dueRows(rows, limit)) {
				const left = budget === undefined ? Infinity : budget - expectedCalls.length;
				if (left <= 0) break;
				const plan = erasurePlan(row.customer, row.erasure);
				expectedCalls.push(...plan.calls.slice(0, left));
				tried.set(row.customer, plan.erased && plan.calls.length <= left);
			}
			expect(world.calls.map((entry) => entry.call)).toEqual(expectedCalls);
			expectBoundedCalls(world.calls, deadline);
			expect(lines(logged).some((line) => line.includes('row(s) deferred'))).toBe(tried.size < dueRows(rows, limit).length);
			expect(deleted).toBe([...tried.values()].filter(Boolean).length);

			const outbox = await db().select().from(stripeDeletionOutbox).all();
			const scrubs = (await db().select().from(stripeScrubOutbox).all()).map((row) => row.customerId);
			const recoveries = await db().select().from(stripeAutoTopupRecoveries).all();
			for (const row of rows) {
				const stored = outbox.find((candidate) => candidate.customerId === row.customer);
				const erased = tried.get(row.customer) === true;
				expect(stored === undefined).toBe(erased);
				expect(scrubs.includes(row.customer)).toBe(row.scrubQueued && !erased);
				expect(recoveries.some((recovery) => recovery.customerId === row.customer)).toBe(
					row.erasure.recovery === 'unresolved' || (row.erasure.recovery === 'resolved' && !erased)
				);
				if (erased && row.erasure.fault.endsWith('customer gone')) expect(reports(row.customer)).not.toEqual([]);
				if (!stored) continue;
				const failed = tried.get(row.customer) === false;
				expect(stored.attempts).toBe(row.attempts + (failed ? 1 : 0));
				if (failed) {
					expect(Date.parse(stored.lastAttemptAt!)).toBeGreaterThanOrEqual(start - 60_000);
					expect(reports(row.customer)).not.toEqual([]);
				}
			}
		}),
		{ numRuns: 200 }
	);
});

test('the unnaming retry settles each due customer once Stripe confirms or says it is gone', async () => {
	const rowArb = fc.record({ last: lastAttemptArb, attempts: fc.nat(3), answer: fc.constantFrom('ok', 'fails', 'gone') });
	await fc.assert(
		fc.asyncProperty(fc.array(rowArb, { maxLength: 12 }), limitArb, budgetArb, async (specs, limit, budget) => {
			await reset();
			const rows = specs.map((spec, i) => ({ ...spec, customer: `cus_${i}` }));
			const world = stripeWorld(new Map(), new Map(rows.map((row) => [row.customer, row.answer])));
			const start = world.clock;
			for (const row of rows) {
				const lastAttemptAt = row.last === null ? null : iso(start - row.last * 60_000);
				await db().insert(stripeScrubOutbox).values({ customerId: row.customer, orgId: 'org', attempts: row.attempts, lastAttemptAt });
			}
			const deadline = budget === undefined ? undefined : start + budget * 1000;

			const scrubbed = await retryStripeCustomerScrubs(limit, deadline);

			const tried = dueRows(rows, limit).slice(0, budget);
			expect(world.calls.map((entry) => entry.call)).toEqual(tried.map((row) => `update ${row.customer}`));
			expectBoundedCalls(world.calls, deadline);
			expect(lines(logged).some((line) => line.includes('row(s) deferred'))).toBe(tried.length < dueRows(rows, limit).length);
			for (const row of tried) expect(reports(row.customer).length > 0).toBe(row.answer !== 'ok');
			expect(scrubbed).toBe(tried.filter((row) => row.answer === 'ok').length);
			const outbox = await db().select().from(stripeScrubOutbox).all();
			for (const row of rows) {
				const stored = outbox.find((candidate) => candidate.customerId === row.customer);
				expect(stored === undefined).toBe(tried.includes(row) && row.answer !== 'fails');
				if (!stored) continue;
				const failed = tried.includes(row);
				expect(stored.attempts).toBe(row.attempts + (failed ? 1 : 0));
				if (failed) expect(Date.parse(stored.lastAttemptAt!)).toBeGreaterThanOrEqual(start - 60_000);
			}
		}),
		{ numRuns: 100 }
	);
});

test('a grant leaves the revocation outbox only once Google confirms, on first try and on retry', async () => {
	const rowArb = fc.record({ last: lastAttemptArb, attempts: fc.nat(3), fails: fc.boolean() });
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom('first try', 'retry'),
			fc.array(rowArb, { maxLength: 12 }),
			limitArb,
			budgetArb,
			fc.boolean(),
			async (path, specs, limit, budget, marksBreak) => {
				await reset();
				const firstTry = path === 'first try';
				// Grants fresh from an erasure have never been attempted.
				const rows = specs.map((spec, i) => ({ ...spec, ...(firstTry ? { last: null, attempts: 0 } : {}), channel: `UC${i}`, token: `token-${i}` }));
				let clock = Date.now();
				vi.spyOn(Date, 'now').mockImplementation(() => clock);
				const start = clock;
				const grants = [];
				for (const row of rows) {
					const refreshTokenEnc = encrypt(row.token);
					const [stored] = await db()
						.insert(googleRevocationOutbox)
						.values({ channelId: row.channel, refreshTokenEnc, attempts: row.attempts, lastAttemptAt: row.last === null ? null : iso(start - row.last * 60_000) })
						.returning();
					grants.push({ id: row.channel, refreshTokenEnc, outboxId: stored.id });
				}
				const deadline = budget === undefined ? undefined : start + budget * 1000;
				const revoked: string[] = [];
				const limits = vi.spyOn(AbortSignal, 'timeout');
				vi.stubGlobal('fetch', async (url: string, init: { body: URLSearchParams }) => {
					expect(url).toBe('https://oauth2.googleapis.com/revoke');
					const token = init.body.get('token')!;
					revoked.push(token);
					clock += 1000;
					if (rows.find((row) => row.token === token)!.fails) throw new Error('google down');
					return new Response('');
				});
				if (marksBreak) await testDb().client.execute("CREATE TRIGGER no_marks BEFORE UPDATE ON google_revocation_outbox BEGIN SELECT RAISE(ABORT, 'broken'); END");

				let confirmed: number | undefined;
				try {
					if (firstTry) await revokeChannelGrants(grants, 'context', deadline);
					else confirmed = await retryGoogleRevocations(limit, deadline);
				} finally {
					if (marksBreak) await testDb().client.execute('DROP TRIGGER no_marks');
				}

				const tried = (firstTry ? rows : dueRows(rows, limit)).slice(0, budget);
				expect(revoked).toEqual(tried.map((row) => row.token));
				// Each call gets what is left of the shared deadline, ten seconds at most.
				expect(limits.mock.calls.map(([limit]) => limit)).toEqual(tried.map((_, i) => Math.min(10_000, deadline === undefined ? Infinity : deadline - start - i * 1000)));
				if (!firstTry) expect(confirmed).toBe(tried.filter((row) => !row.fails).length);
				const outbox = await db().select().from(googleRevocationOutbox).all();
				for (const row of rows) {
					const stored = outbox.find((candidate) => candidate.channelId === row.channel);
					expect(stored === undefined).toBe(tried.includes(row) && !row.fails);
					if (!stored) continue;
					const marked = tried.includes(row) && !marksBreak;
					expect(stored.attempts).toBe(row.attempts + (marked ? 1 : 0));
					if (marked) expect(Date.parse(stored.lastAttemptAt!)).toBeGreaterThanOrEqual(start - 60_000);
					if (tried.includes(row)) expect(reports(row.channel).length).toBeGreaterThanOrEqual(marksBreak ? 2 : 1);
				}
				const unreached = (firstTry ? rows.length : dueRows(rows, limit).length) - tried.length;
				expect(lines(logged).some((line) => line.includes(firstTry ? `${unreached} grant revocation(s) stay queued` : `${unreached} row(s) deferred`))).toBe(unreached > 0);
			}
		),
		{ numRuns: 200 }
	);
});

const zonesArb = fc.record({
	expired: fc.oneof(fc.nat(3), fc.integer({ min: 49, max: 110 })),
	erased: fc.oneof(fc.nat(3), fc.integer({ min: 49, max: 60 })),
	kept: fc.nat(3),
	age: fc.integer({ min: 1, max: 5_000_000 })
});

/** Rows past the cutoff, already erased past it, and at or after it. */
function zonedRows(zones: { expired: number; erased: number; kept: number; age: number }, cutoff: number) {
	const make = (count: number, stored: boolean, createdAt: (i: number) => number) =>
		Array.from({ length: count }, (_, i) => ({ stored, createdAt: iso(createdAt(i)) }));
	return [
		...make(zones.erased, false, (i) => cutoff - zones.age - i),
		...make(zones.expired, true, (i) => cutoff - zones.age - i),
		// The first kept row sits exactly on the cutoff.
		...make(zones.kept, true, (i) => cutoff + i * zones.age)
	].map((row, i) => ({ ...row, key: `row-${i}` }));
}

test('each retention sweep erases only stored identifiers past their cutoff, fifty at a time', async () => {
	await fc.assert(
		fc.asyncProperty(zonesArb, zonesArb, zonesArb, async (consentZones, auditZones, actionZones) => {
			await reset();
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);
			await seedUser('user-1');
			const consentRows = zonedRows(consentZones, now - CONSENT_EMAIL_RETENTION_MS);
			const auditRows = zonedRows(auditZones, now - AUDIT_HANDLE_RETENTION_MS);
			const actionRows = zonedRows(actionZones, now - AUDIT_HANDLE_RETENTION_MS);
			if (consentRows.length) {
				await db().insert(consents).values(
					consentRows.map((row) => ({ userId: 'user-1', email: row.stored ? `${row.key}@example.com` : null, docVersion: 'v', checkboxText: 't', ip: 'ip', userAgent: row.key, createdAt: row.createdAt }))
				);
			}
			if (auditRows.length) {
				await db().insert(auditLog).values(
					auditRows.map((row) => ({ channelId: 'UC', commentId: row.key, action: 'reject', reason: 'r', actor: 'system', authorHandle: row.stored ? `@${row.key}` : null, createdAt: row.createdAt }))
				);
			}
			if (actionRows.length) {
				await db().insert(moderationActions).values(
					actionRows.map((row) => ({ commentId: row.key, channelId: 'UC', action: 'ban', reason: 'r', state: 'completed', authorHandle: row.stored ? `@${row.key}` : null, createdAt: row.createdAt }))
				);
			}
			const snapshot = async () => ({
				consents: await db().select().from(consents).orderBy(consents.id).all(),
				audit: await db().select().from(auditLog).orderBy(auditLog.id).all(),
				actions: await db().select().from(moderationActions).orderBy(moderationActions.commentId).all()
			});
			const before = await snapshot();

			const left = [consentZones.expired, auditZones.expired, actionZones.expired];
			const batch = (count: number) => Math.min(count, 50);
			while (true) {
				expect(await nullExpiredConsentEmails()).toBe(batch(left[0]));
				expect(await nullExpiredHandles()).toEqual({ auditLog: batch(left[1]), moderationActions: batch(left[2]) });
				if (left.every((count) => count === 0)) break;
				for (const [i, count] of left.entries()) left[i] = count - batch(count);
			}

			const expired = (rows: { key: string; createdAt: string }[], cutoff: number) =>
				new Set(rows.filter((row) => Date.parse(row.createdAt) < cutoff).map((row) => row.key));
			const oldConsents = expired(consentRows, now - CONSENT_EMAIL_RETENTION_MS);
			const oldAudit = expired(auditRows, now - AUDIT_HANDLE_RETENTION_MS);
			const oldActions = expired(actionRows, now - AUDIT_HANDLE_RETENTION_MS);
			expect(await snapshot()).toEqual({
				consents: before.consents.map((row) => (oldConsents.has(row.userAgent!) ? { ...row, email: null } : row)),
				audit: before.audit.map((row) => (oldAudit.has(row.commentId) ? { ...row, authorHandle: null } : row)),
				actions: before.actions.map((row) => (oldActions.has(row.commentId) ? { ...row, authorHandle: null } : row))
			});
		}),
		{ numRuns: 100 }
	);
});

test('each retention cutoff is its retention period before now', () => {
	fc.assert(
		fc.property(fc.integer({ min: 1_000_000_000_000, max: 4_000_000_000_000 }), (now) => {
			vi.spyOn(Date, 'now').mockReturnValue(now);
			for (const [cutoff, retention] of [
				[consentEmailCutoffIso, CONSENT_EMAIL_RETENTION_MS],
				[auditHandleCutoffIso, AUDIT_HANDLE_RETENTION_MS]
			] as const) {
				expect(Date.parse(cutoff(now + 5))).toBe(Math.trunc(now + 5 - retention));
				expect(cutoff()).toBe(cutoff(now));
			}
		})
	);
});
