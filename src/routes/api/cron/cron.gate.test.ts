// The tick with the real billing gate, retention sweeps and quota write. Only outbound work is faked.
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import { asc } from 'drizzle-orm';
import { DAY_MS, seedConsent, seedUser, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channels, consents, moderationActions, organizations, youtubeQuotaUsage } from '$lib/server/db/schema';
import { AUDIT_HANDLE_RETENTION_MS, CONSENT_EMAIL_RETENTION_MS } from '$lib/server/deletion';
import { recordYoutubeUnits } from '$lib/server/quota';
import { channelRun, cronEvent } from '$lib/server/cronTestSupport';
import '$lib/server/testarbitraries';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined>, runChannel: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/welcomeEmail', () => ({ sweepWelcomeEmails: vi.fn(async () => null) }));
vi.mock('$lib/server/contactNotification', () => ({ retryContactNotifications: vi.fn(async () => null) }));
vi.mock('$lib/server/signupAlert', () => ({ sendDueSignupAlert: vi.fn(async () => null) }));
vi.mock('$lib/server/pipeline', () => ({ runChannel: mocks.runChannel }));
vi.mock('$lib/server/feedbackDigest', async (original) => ({ ...(await original<object>()), generateFeedbackDigest: vi.fn(async () => ({ status: 'skipped' })) }));

import { GET } from './+server';

const TABLES = ['cron_workload_state', 'feedback_digests', 'channels', 'organizations', 'youtube_quota_usage', 'consents', 'audit_log', 'moderation_actions', 'users'];
setupTestDb(TABLES);

async function reset(dryRun = false) {
	await wipeTables(TABLES);
	mocks.runChannel.mockReset().mockResolvedValue(channelRun());
	Object.assign(mocks.env, { CRON_SECRET: 'synthetic-cron-secret', DRY_RUN: String(dryRun), ENCRYPTION_KEY: 'synthetic-key', MODERATY_DEPLOYMENT: 'official-hosted', UNLIMITED_ACCESS_EMAILS: '' });
}
beforeEach(async () => {
	for (const method of ['info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
	await reset();
});
const tick = async (secret = 'synthetic-cron-secret') => (await GET(cronEvent({ authorization: `Bearer ${secret}` }))).json();

test('YouTube use waiting to be written is written by the next live tick, once, and never by a refused request', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (calls) => {
			await reset();
			const written = () => testDb().db.select().from(youtubeQuotaUsage);
			for (let call = 0; call < calls; call++) recordYoutubeUnits('comments.list', Date.now());
			await expect(tick('wrong')).rejects.toMatchObject({ status: 401 });
			expect(await written()).toEqual([]);
			await tick();
			const [row, ...others] = await written();
			expect(others).toEqual([]);
			expect(row).toMatchObject({ units: calls });
			await tick();
			expect(await written()).toEqual([row]);
		}),
		{ numRuns: 100 }
	);
});

test('ticks go only to channels whose organization can pay, and an unreadable complimentary list turns them red without stopping those', async () => {
	const teamArb = fc.record({ credits: fc.constantFrom(null, 1, 100), ran: fc.option(fc.nat({ max: 3 }), { nil: null }) });
	await fc.assert(
		fc.asyncProperty(fc.array(teamArb, { minLength: 1, maxLength: 4 }), fc.boolean(), async (teams, unreadable) => {
			await reset();
			if (unreadable) mocks.env.UNLIMITED_ACCESS_EMAILS = 'not-an-email';
			for (const [index, { credits, ran }] of teams.entries()) {
				await testDb().db.insert(organizations).values({ id: `org${index}`, name: 'Team', creditsRemaining: credits });
				await testDb().db.insert(channels).values({ id: `UC${index}`, title: 'Channel', refreshTokenEnc: 'enc', userId: `owner${index}`, orgId: `org${index}`, lastRunAt: ran === null ? null : new Date(ran).toISOString() });
			}
			// The list only matters once some team has not paid.
			const unclear = unreadable && teams.some(({ credits }) => credits === null);
			for (const _ of teams) {
				const body = await tick();
				expect(body.ok).toBe(!unclear);
				expect(body.complimentaryAccessError ?? false).toBe(unclear);
				expect(body.failureDiagnostics.some(({ operation }: { operation: string }) => operation === 'complimentary_access')).toBe(unclear);
			}
			const paying = teams.flatMap(({ credits }, index) => (credits === null ? [] : [`UC${index}`]));
			expect([...new Set(mocks.runChannel.mock.calls.map(([id]) => id))].toSorted()).toEqual(paying);
		}),
		{ numRuns: 100 }
	);
});

test('personal details past their retention period are erased by a live tick, which counts them and keeps the records; a dry run erases nothing', async () => {
	const ageArb = fc.array(fc.boolean(), { maxLength: 5 });
	await fc.assert(
		fc.asyncProperty(ageArb, ageArb, ageArb, fc.boolean(), async (consentAges, auditAges, actionAges, dry) => {
			await reset(dry);
			const at = (expired: boolean, period: number) => new Date(Date.now() - period + (expired ? -DAY_MS : DAY_MS)).toISOString();
			for (const [index, expired] of consentAges.entries()) await seedConsent(await seedUser(`u${index}`), at(expired, CONSENT_EMAIL_RETENTION_MS));
			const record = { channelId: 'UC', reason: 'rule', authorHandle: '@handle' };
			for (const [index, expired] of auditAges.entries()) await testDb().db.insert(auditLog).values({ ...record, commentId: `a${index}`, action: 'reject', actor: 'system', createdAt: at(expired, AUDIT_HANDLE_RETENTION_MS) });
			for (const [index, expired] of actionAges.entries()) await testDb().db.insert(moderationActions).values({ ...record, commentId: `m${index}`, action: 'ban', state: 'completed', createdAt: at(expired, AUDIT_HANDLE_RETENTION_MS) });
			const world = async () => [await testDb().db.select().from(consents).orderBy(asc(consents.userId)), await testDb().db.select().from(auditLog).orderBy(asc(auditLog.commentId)), await testDb().db.select().from(moderationActions).orderBy(asc(moderationActions.commentId))] as const;
			const [consentRows, auditRows, actionRows] = await world();

			const body = await tick();

			const due = (ages: boolean[]) => (dry ? 0 : ages.filter(Boolean).length);
			expect(body).toMatchObject({ ok: true, dryRun: dry, consentEmailsNulled: due(consentAges), auditHandlesNulled: due(auditAges), actionHandlesNulled: due(actionAges) });
			expect(await world()).toEqual([
				consentRows.map((row, index) => (!dry && consentAges[index] ? { ...row, email: null } : row)),
				auditRows.map((row, index) => (!dry && auditAges[index] ? { ...row, authorHandle: null } : row)),
				actionRows.map((row, index) => (!dry && actionAges[index] ? { ...row, authorHandle: null } : row))
			]);
		}),
		{ numRuns: 100 }
	);
});
