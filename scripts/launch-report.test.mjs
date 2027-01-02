// The report is compared with counts made from the same rows in plain
// JavaScript, over databases with every state the report distinguishes.
import fc from 'fast-check';
import { createClient } from '@libsql/client';
import { expect, test, vi } from 'vitest';
import { buildReport, parseArgs, REQUIRED_TABLES } from './launch-report.mjs';
import { everyRow, migratedDatabases, store } from './test-fixtures/migrated-database.mjs';
import { runScript, withDatabase } from './test-fixtures/run-script.mjs';

const migrated = migratedDatabases('launch-report');
const DAY = 24 * 60 * 60 * 1000;
const PRIVATE = 'PRIVATE';
const WINDOW = { since: '2026-10-04T00:00:00.000Z', until: '2026-10-06T00:00:00.000Z' };
const at = (time, ms = 0) => new Date(Date.parse(time) + ms).toISOString();
const inside = (time) => time >= WINDOW.since && time < WINDOW.until;

// --- a database in any state ---------------------------------------------------

const timeArb = fc.constantFrom(at(WINDOW.since, -1), WINDOW.since, at(WINDOW.since, DAY), at(WINDOW.until, -1), WINDOW.until, at(WINDOW.until, 9 * DAY));
const maybeTime = fc.option(timeArb, { freq: 2 });
const list = (arb, maxLength = 5) => fc.array(arb, { maxLength });
const indexArb = fc.nat({ max: 2 });
const ofOne = (...values) => fc.constantFrom(...values);

const ownersArb = ofOne([null, null], [null, 0], [null, 1], [0, 0], [1, 0], [1, 1]).map(([user, org]) => ({ user_id: user === null ? null : `${PRIVATE}-user-${user}`, org_id: org === null ? null : `${PRIVATE}-org-${org}` }));
const grantArb = fc.record({ created_at: timeArb, delta: ofOne(100, 500, 0, -100), reason: ofOne('purchase', 'purchase', 'purchase', 'adjust'), ref_type: ofOne('checkout_session', 'checkout_session', 'payment_intent'), ownOrg: ofOne(true, true, false) });
const WELCOME_STATES = ['never_sent', 'historical_unknown', 'queued', 'claimed', 'in_flight', 'accepted', 'retryable_failure', 'permanent_failure', 'suppressed', 'ambiguous'];

const worldArb = fc.record({
	users: list(fc.record({ deleted: fc.boolean(), created_at: timeArb, zero_credits_since: maybeTime })),
	organizations: list(fc.record({
		personal: fc.boolean(), credits_remaining: ofOne(null, -100, 0, 50, 130), auto_topup_state: ofOne(null, 'idle', 'disabled'),
		auto_topup_enabled: ofOne(null, 0, 1), auto_topup_pause_reason: ofOne(null, null, 'refund')
	})),
	channels: list(fc.record({
		owners: ownersArb, active: ofOne(0, 1), last_run_status: ofOne(null, 'success', 'failed'), last_run_error: ofOne(null, 'token', 'quota', 'timeout'),
		last_success_at: maybeTime, last_run_at: maybeTime, moderation_dry_run_used_at: maybeTime, feedback_dry_run_used_at: maybeTime, created_at: timeArb
	}), 8),
	comments: list(fc.record({ channel: indexArb, status: ofOne('pending', 'approved', 'held', 'rejected', 'deleted', 'restoring'), human_dispatch_state: ofOne(null, 'in_flight', 'uncertain') })),
	moderation_actions: list(fc.record({ state: ofOne('pending', 'dispatched', 'cancelling', 'completed') })),
	audit_log: list(fc.record({ action: ofOne('approve', 'hold', 'dry-run', 'delete', 'restore') })),
	feedback_digests: list(fc.record({ status: ofOne('complete', 'failed', 'deferred', 'dry-run-pending', 'dry-run-failed') })),
	welcome_emails: list(fc.record({ state: ofOne(...WELCOME_STATES) }), 8),
	contact_submissions: list(fc.record({ status: ofOne('pending', 'verified'), notification_due_at: maybeTime, notification_sent_at: maybeTime })),
	// updated_at moves when Stripe repeats a message, so it must never date a grant.
	checkouts: list(fc.record({ org: indexArb, product: ofOne('credits_100', 'credits_500', 'hosted', 'lifetime', 'test'), status: ofOne('pending', 'open', 'expired', 'fulfilled', 'manual_refund_required'), updated_at: timeArb, grant: fc.option(grantArb, { freq: 4 }), entitled: maybeTime }), 8),
	ledger: list(fc.record({ reason: ofOne('consume', 'auto_topup', 'refund', 'adjust'), delta: fc.integer({ min: -200, max: 200 }), created_at: timeArb })),
	stripe_subscription_periods: list(fc.record({ subscription: indexArb, org: indexArb, status: ofOne('paid', 'refunded', 'void'), created_at: timeArb }), 6),
	entitlements: list(fc.record({ status: ofOne('released', 'refunded'), created_at: timeArb }), 2),
	slots: fc.uniqueArray(fc.integer({ min: 1, max: 1000 }), { maxLength: 4 }),
	stripe_dispute_reversals: list(fc.record({ status: ofOne('pending', 'won', 'lost') })),
	stripe_auto_topup_recoveries: list(fc.record({ resolved_at: maybeTime })),
	stripe_events: list(fc.record({ processed_at: maybeTime })),
	waiting: fc.record(Object.fromEntries(['stripe_pending_reversals', 'stripe_deletion_outbox', 'google_revocation_outbox', 'stripe_scrub_outbox'].map((table) => [table, fc.nat({ max: 3 })])))
});

const without = (row, ...names) => Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));
const org = (i) => `${PRIVATE}-org-${i}`;
const session = (i) => `${PRIVATE}-session-${i}`;
/** The ledger row of a checkout; one for another team, or of another kind, is no grant of it. */
const grantRow = ({ org: owner, grant }, i) => ({ ...without(grant, 'ownOrg'), org_id: org(grant.ownOrg ? owner : owner + 10), ref_id: session(i) });

/** The rows of a world, by table. Every text the report has no use for is private. */
function rowsOf(world) {
	return {
		users: world.users.map(({ deleted, ...row }, i) => ({ ...row, id: `${PRIVATE}-user-${i}`, google_sub: `${deleted ? 'deleted:' : ''}${PRIVATE}-${i}` })),
		organizations: world.organizations.map(({ personal, ...row }, i) => ({ ...row, id: org(i), personal_for: personal ? `${PRIVATE}-user-${i}` : null })),
		channels: world.channels.map(({ owners, ...row }, i) => ({ ...row, ...owners, id: `${PRIVATE}-channel-${i}` })),
		comments: world.comments.map(({ channel, ...row }) => ({ ...row, channel_id: `${PRIVATE}-channel-${channel}` })),
		moderation_actions: world.moderation_actions, audit_log: world.audit_log, feedback_digests: world.feedback_digests, welcome_emails: world.welcome_emails.map((row) => ({ ...row, template_version: 1 })),
		contact_submissions: world.contact_submissions,
		stripe_checkout_attempts: world.checkouts.map(({ org: owner, product, status, updated_at }, i) => ({ org_id: org(owner), product, status, updated_at, created_at: updated_at, stripe_session_id: session(i) })),
		credit_transactions: [...world.checkouts.flatMap((checkout, i) => (checkout.grant ? [grantRow(checkout, i)] : [])), ...world.ledger.map((row) => ({ ...row, org_id: org(0), ref_type: 'other' }))],
		stripe_subscription_periods: world.stripe_subscription_periods.map(({ subscription, org: owner, ...row }) => ({ ...row, subscription_id: `${PRIVATE}-subscription-${subscription}`, org_id: org(owner) })),
		stripe_lifetime_entitlements: [
			...world.checkouts.flatMap(({ entitled }, i) => (entitled ? [{ status: 'active', slot: 900 + i, org_id: `${PRIVATE}-entitled-${i}`, checkout_session_id: session(i), created_at: entitled }] : [])),
			...world.entitlements.map((row, i) => ({ ...row, slot: 800 + i }))
		],
		stripe_dispute_reversals: world.stripe_dispute_reversals, stripe_auto_topup_recoveries: world.stripe_auto_topup_recoveries, stripe_events: world.stripe_events,
		...Object.fromEntries(Object.entries(world.waiting).map(([table, rows]) => [table, Array.from({ length: rows }, () => ({}))]))
	};
}

/** Stores a world in a migrated database, with a private text in every text column it leaves open. */
async function databaseOf(world) {
	const url = await migrated();
	const filledRows = await withDatabase(url, async (client) => {
		await client.execute('PRAGMA foreign_keys = OFF');
		for (const slot of world.slots) await client.execute({ sql: 'UPDATE stripe_lifetime_slots SET active_org_id = ? WHERE slot = ?', args: [org(slot), slot] });
		const filled = {};
		for (const [table, rows] of Object.entries(rowsOf(world))) {
			const texts = (await client.execute(`SELECT name FROM pragma_table_info('${table}') WHERE upper(type) = 'TEXT'`)).rows.map((column) => column.name);
			filled[table] = rows.map((row, i) => ({ ...Object.fromEntries(texts.map((name) => [name, `${PRIVATE}-${table}-${name}-${i}`])), ...row }));
		}
		return filled;
	});
	await store(url, filledRows);
	return url;
}

// --- the same counts, made from the rows ---------------------------------------

const count = (rows, test = () => true) => rows.filter(test).length;
const sum = (rows, name) => rows.reduce((total, row) => total + (row[name] ?? 0), 0);
const distinct = (values) => new Set(values.filter((value) => value !== null)).size;
function tally(values) {
	const counts = {};
	for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
	return counts;
}

function expectedReport(world) {
	const rows = rowsOf(world);
	const { users, organizations, channels, comments, credit_transactions: ledger, stripe_subscription_periods: periods, stripe_lifetime_entitlements: entitlements } = rows;
	const isGrant = ({ grant }) => grant?.ownOrg && grant.reason === 'purchase' && grant.ref_type === 'checkout_session' && grant.delta > 0 && inside(grant.created_at);
	const starts = Object.values(Object.groupBy(periods, (period) => period.subscription_id)).map((group) => group.map((period) => period.created_at).sort()[0]);
	const live = ({ google_sub }) => !google_sub.startsWith('deleted:');
	const failed = channels.filter((channel) => channel.last_run_status === 'failed');
	const counted = (table, name, ...values) => count(rows[table], (row) => values.includes(row[name]));
	return {
		report: 'launch-activity-snapshot',
		window: WINDOW,
		users: {
			live: count(users, live), tombstoned: count(users, (user) => !live(user)),
			signedUpInWindow: count(users, (user) => inside(user.created_at)), liveSignedUpInWindow: count(users, (user) => live(user) && inside(user.created_at)),
			inZeroCreditCountdown: count(users, (user) => live(user) && user.zero_credits_since !== null)
		},
		organizations: {
			total: organizations.length, personal: count(world.organizations, (row) => row.personal), shared: count(world.organizations, (row) => !row.personal),
			withMeteredCredits: count(organizations, (row) => row.credits_remaining !== null), withPositiveCredits: count(organizations, (row) => row.credits_remaining > 0),
			creditsRemainingTotal: sum(organizations, 'credits_remaining'),
			autoTopupDisabled: counted('organizations', 'auto_topup_state', 'disabled'), autoTopupPaused: count(organizations, (row) => row.auto_topup_pause_reason !== null)
		},
		channels: {
			total: channels.length, active: count(channels, (row) => row.active === 1), inactive: count(channels, (row) => row.active === 0),
			orphanedAwaitingClaim: count(channels, (row) => row.user_id === null && row.org_id === null),
			detachedAwaitingReconnect: count(channels, (row) => row.user_id === null && row.org_id !== null),
			orgsWithChannels: distinct(channels.map((row) => row.org_id)), usersWhoConnected: distinct(channels.map((row) => row.user_id)),
			createdInWindow: count(channels, (row) => inside(row.created_at)),
			moderationPreviewAttempted: count(channels, (row) => row.moderation_dry_run_used_at !== null), feedbackPreviewAttempted: count(channels, (row) => row.feedback_dry_run_used_at !== null),
			everSuccessfulLiveRun: count(channels, (row) => row.last_success_at !== null),
			latestRunSucceeded: counted('channels', 'last_run_status', 'success'), latestRunFailed: failed.length,
			// Stored comments prove a live run: a preview never stores any.
			neverRun: count(channels, (row) => row.last_run_status === null && row.last_success_at === null && !comments.some((comment) => comment.channel_id === row.id)),
			lastRunFailureByCategory: tally(failed.map((row) => row.last_run_error ?? 'uncategorized'))
		},
		moderation: {
			commentsByStatus: tally(comments.map((row) => row.status)), auditActionsByType: tally(rows.audit_log.map((row) => row.action)),
			actionsByState: tally(rows.moderation_actions.map((row) => row.state)), feedbackDigestsByStatus: tally(rows.feedback_digests.map((row) => row.status)),
			humanDispatchesByState: tally(comments.flatMap((row) => row.human_dispatch_state ?? []))
		},
		lifecycle: { welcomeEmailsByState: tally(rows.welcome_emails.map((row) => row.state)), contactSubmissionsByStatus: tally(rows.contact_submissions.map((row) => row.status)) },
		billing: {
			stripeCheckoutAttemptsByStatus: tally(world.checkouts.map((row) => row.status)), stripeCheckoutAttemptsByProduct: tally(world.checkouts.map((row) => row.product)),
			stripeCheckoutsFlaggedManualRefund: count(world.checkouts, (row) => row.status === 'manual_refund_required'),
			// The operator's own test purchase is no customer's.
			stripeCreditGrantsInWindow: count(world.checkouts, (row) => row.product !== 'test' && isGrant(row)),
			stripeTestCreditGrantsInWindow: count(world.checkouts, (row) => row.product === 'test' && isGrant(row)),
			stripeLifetimeGrantsInWindow: count(world.checkouts, (row) => row.entitled !== null && inside(row.entitled)),
			stripeHostedSubscriptionsStartedInWindow: count(starts, inside),
			creditLedgerByReason: Object.fromEntries(Object.entries(Object.groupBy(ledger, (row) => row.reason)).map(([reason, group]) => [reason, { rows: group.length, netCredits: sum(group, 'delta') }])),
			subscriptionPeriodsByStatus: tally(periods.map((row) => row.status)),
			orgsWithPaidSubscriptionPeriod: distinct(periods.filter((row) => row.status === 'paid').map((row) => row.org_id)),
			lifetimeEntitlementsByStatus: tally(entitlements.map((row) => row.status)),
			lifetimeSlots: { total: 1000, held: world.slots.length }
		},
		attention: {
			pendingReversals: world.waiting.stripe_pending_reversals, pendingDeletionOutbox: world.waiting.stripe_deletion_outbox,
			pendingGoogleRevocationOutbox: world.waiting.google_revocation_outbox, pendingStripeScrubOutbox: world.waiting.stripe_scrub_outbox,
			pendingDisputeReversals: counted('stripe_dispute_reversals', 'status', 'pending'),
			unresolvedAutoTopupRecoveries: counted('stripe_auto_topup_recoveries', 'resolved_at', null), unprocessedStripeEvents: counted('stripe_events', 'processed_at', null),
			pendingContactNotifications: count(rows.contact_submissions, (row) => row.notification_due_at !== null && row.notification_sent_at === null),
			// An owner who switched top-up off needs no help; a pause or a failed charge does.
			orgsAutoTopupNeedingAttention: count(organizations, (row) => row.auto_topup_pause_reason !== null || (row.auto_topup_enabled === 1 && row.auto_topup_state === 'disabled')),
			activeChannelsLatestRunFailed: count(failed, (row) => row.active === 1),
			usersInZeroCreditCountdown: count(users, (user) => live(user) && user.zero_credits_since !== null),
			uncertainHumanDispatches: counted('comments', 'human_dispatch_state', 'uncertain'), restoringComments: counted('comments', 'status', 'restoring'),
			queuedModerationActions: counted('moderation_actions', 'state', 'pending', 'dispatched', 'cancelling'),
			failedFeedbackDigests: counted('feedback_digests', 'status', 'failed'), deferredFeedbackDigests: counted('feedback_digests', 'status', 'deferred'),
			failedFeedbackDryRuns: counted('feedback_digests', 'status', 'dry-run-failed'), pendingFeedbackDryRuns: counted('feedback_digests', 'status', 'dry-run-pending'),
			failedWelcomeEmails: counted('welcome_emails', 'state', 'permanent_failure', 'ambiguous'),
			backloggedWelcomeEmails: counted('welcome_emails', 'state', 'queued', 'claimed', 'in_flight', 'retryable_failure')
		}
	};
}

/** A client whose transactions are watched; a hook may change or break what each read gives. */
function watched(url, { onRead = (_sql, result) => result, rollbackFails = false } = {}) {
	const client = createClient({ url });
	const seen = { reads: [], modes: [], ended: [] };
	const end = (how, tx) => async () => {
		seen.ended.push(how);
		await tx[how]();
		if (how === 'rollback' && rollbackFails) throw new Error('rollback unavailable');
	};
	return {
		seen,
		close: () => client.close(),
		execute: () => { throw new Error('a read left the snapshot'); },
		transaction: async (mode) => {
			seen.modes.push(mode);
			const tx = await client.transaction(mode);
			return {
				execute: async (statement) => {
					const sql = statement.sql ?? statement;
					seen.reads.push(sql);
					return onRead(sql, await tx.execute(statement), seen.reads.length - 1);
				},
				commit: end('commit', tx), rollback: end('rollback', tx)
			};
		}
	};
}

async function report(url, options) {
	const client = watched(url, options);
	try {
		return { seen: client.seen, value: await buildReport(client, WINDOW) };
	} catch (error) {
		return { seen: client.seen, error };
	} finally {
		client.close();
	}
}

// --- tests -----------------------------------------------------------------------

test('every number matches the stored rows, all read from one snapshot, and nothing private is in the report', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, async (world) => {
			const url = await databaseOf(world);
			const before = Date.now();
			let firstRead;
			const { value, error, seen } = await report(url, { onRead: (_sql, result) => { firstRead ??= Date.now(); return result; } });
			expect(error).toBeUndefined();
			const { observedAt, ...counts } = value;
			expect(counts).toEqual(expectedReport(world));
			expect(JSON.stringify(value)).not.toContain(PRIVATE);
			expect(Date.parse(observedAt)).toBeGreaterThanOrEqual(before);
			expect(Date.parse(observedAt)).toBeLessThanOrEqual(firstRead);
			expect(seen).toMatchObject({ modes: ['read'], ended: ['commit'] });
		}),
		{ numRuns: 100 }
	);
});

test('a read that fails, or gives no usable number, stops the report and releases the snapshot', async () => {
	const url = await migrated();
	const { length } = (await report(url)).seen.reads;
	const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
	const damages = {
		throws: () => { throw new Error('database gone'); },
		'no row': () => ({ rows: [] }),
		'no number': (row) => ({ rows: [{ ...row, n: null }] }),
		'not a number': (row) => ({ rows: [{ ...row, n: 'many' }] }),
		'no total': (row) => ({ rows: [{ ...row, s: null }] }),
		'no name': (row) => ({ rows: [{ ...row, k: null }] })
	};
	await fc.assert(
		// The first read lists the tables; every later one gives numbers.
		fc.asyncProperty(fc.integer({ min: 1, max: length - 1 }), fc.constantFrom(...Object.keys(damages)), fc.boolean(), async (index, damage, rollbackFails) => {
			stderr.mockClear();
			const { value, error, seen } = await report(url, {
				rollbackFails,
				onRead: (_, result, i) => (i === index ? damages[damage]({ k: 'name', n: 1, s: 1 }) : result)
			});
			const sql = seen.reads[index];
			// An empty breakdown is a true zero, and a plain count has no name or total to lose.
			const harmless = { 'no row': /GROUP BY \w+$/.test(sql), 'no name': !/ AS k\b/.test(sql), 'no total': !/ AS s\b/.test(sql) }[damage] ?? false;
			expect(error === undefined, sql).toBe(harmless);
			expect(value !== undefined).toBe(harmless);
			expect(seen.ended).toEqual([harmless ? 'commit' : 'rollback']);
			if (!harmless) {
				expect(error.message).toMatch(damage === 'throws' ? /launch-report: query [\w.]+ failed.*database gone/ : /launch-report: query [\w.]+ failed.*malformed aggregate/);
				expect(stderr.mock.calls.flat().join(' ').includes('rollback unavailable')).toBe(rollbackFails);
			}
		}),
		{ numRuns: 150 }
	);
	stderr.mockRestore();
});

test('a database without all the tables is refused before any count, naming exactly the missing ones', async () => {
	await fc.assert(
		fc.asyncProperty(fc.subarray(REQUIRED_TABLES, { minLength: 1, maxLength: 5 }), async (missing) => {
			const url = await migrated();
			await withDatabase(url, (client) => client.executeMultiple(`PRAGMA foreign_keys = OFF;${missing.map((table) => `DROP TABLE ${table};`).join('')}`));
			const { error, seen } = await report(url);
			expect(error.message.split(/: | — /)[2].split(', ').sort()).toEqual([...missing].sort());
			expect(seen.reads).toHaveLength(1);
		}),
		{ numRuns: 100 }
	);
});

const pad = (value, length = 2) => String(value).padStart(length, '0');
/** A calendar day; not every one exists. */
const dayArb = fc.record({ year: fc.oneof(fc.integer({ min: 0, max: 9999 }), fc.constantFrom(0, 400, 1900, 2000, 2024)), month: fc.integer({ min: 0, max: 13 }), day: fc.oneof(fc.integer({ min: 0, max: 32 }), fc.constantFrom(28, 29, 30, 31)) });
const isLeap = (year) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const exists = ({ year, month, day }) => month >= 1 && month <= 12 && day >= 1 && day <= [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

test('a day is accepted exactly when the calendar has it', () => {
	fc.assert(
		fc.property(dayArb, fc.constantFrom('', 'T00:00Z', 'T00:00:00Z', 'T00:00:00.000Z', 'T00:00+00:00'), (day, time) => {
			const text = `${pad(day.year, 4)}-${pad(day.month)}-${pad(day.day)}`;
			const parse = () => parseArgs(['--since', `${text}${time}`, '--until', '9999-12-31T23:59Z']);
			if (exists(day)) expect(parse().since).toBe(`${text}T00:00:00.000Z`);
			else expect(parse).toThrow(`--since is not a valid timestamp: ${text}`);
		}),
		{ numRuns: 500 }
	);
});

test('a moment in any zone names the same window, and an open end is filled with 30 days', () => {
	const momentArb = fc.integer({ min: Date.UTC(1990, 0, 1), max: Date.UTC(2090, 0, 1) });
	fc.assert(
		fc.property(fc.uniqueArray(momentArb, { minLength: 2, maxLength: 2 }), fc.integer({ min: -14 * 60, max: 14 * 60 }), momentArb, fc.boolean(), (moments, offset, now, untilFirst) => {
			const [since, until] = moments.sort((a, b) => a - b);
			const iso = (ms) => new Date(ms).toISOString();
			const zoned = (ms) => iso(ms + offset * 60_000).replace('Z', `${offset < 0 ? '-' : '+'}${pad(Math.trunc(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`);
			const both = [['--since', zoned(since)], ['--until', zoned(until)]];
			expect(parseArgs((untilFirst ? both.reverse() : both).flat(), now)).toEqual({ since: iso(since), until: iso(until) });
			expect(parseArgs(['--until', zoned(until)], now)).toEqual({ since: iso(until - 30 * DAY), until: iso(until) });
			expect(parseArgs([], now)).toEqual({ since: iso(now - 30 * DAY), until: iso(now) });
			expect(parseArgs(['--since', zoned(now - 1)], now)).toEqual({ since: iso(now - 1), until: iso(now) });
			for (const empty of [until, until + 1]) expect(() => parseArgs(['--since', iso(empty), '--until', iso(until)])).toThrow('window is empty');
		})
	);
});

test('arguments that leave the window in doubt are refused', () => {
	const junkArb = fc.oneof(fc.string(), fc.constantFrom('yesterday', 'October 4, 2026', '2026-10-04T15:00', '2026-10-04 15:00Z', '2026-10-4', '2026-10-04T25:00Z', '2026-10-04T15:61Z', '1760000000000'));
	fc.assert(
		fc.property(junkArb, fc.constantFrom('--since', '--until'), (junk, flag) => {
			expect(() => parseArgs([flag, junk])).toThrow(flag);
			expect(() => parseArgs([flag, ` ${WINDOW.since}`])).toThrow(flag);
			expect(() => parseArgs([flag, `${WINDOW.since} `])).toThrow(flag);
			expect(() => parseArgs([flag])).toThrow(`${flag} needs`);
			expect(() => parseArgs([flag, WINDOW.since, flag, WINDOW.since])).toThrow(`duplicate ${flag}`);
			expect(() => parseArgs([`${flag}${junk}x`, WINDOW.since])).toThrow('unknown argument');
		})
	);
});

test('the command prints that same report, changes nothing, and tells a wrong argument from a broken database', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, async (world) => {
			const url = await databaseOf(world);
			const before = await everyRow(url);
			const window = ['--since', WINDOW.since, '--until', WINDOW.until];
			const run = (args, address = url) => runScript('launch-report', { args, env: { TURSO_DATABASE_URL: address } });
			const printed = await run(window);
			expect(printed, printed.output).toMatchObject({ code: 0, stderr: '' });
			const { observedAt: _observedAt, ...counts } = JSON.parse(printed.stdout);
			expect(counts).toEqual(expectedReport(world));
			expect(await run([...window].reverse())).toMatchObject({ code: 2, stdout: '', stderr: expect.stringContaining('Usage:') });
			expect(await run(window, '')).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('TURSO_DATABASE_URL') });
			expect(await everyRow(url)).toEqual(before);
			await withDatabase(url, (client) => client.execute('DROP TABLE stripe_events'));
			expect(await run(window)).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('stripe_events') });
		}),
		{ numRuns: 100 }
	);
}, 230_000);
