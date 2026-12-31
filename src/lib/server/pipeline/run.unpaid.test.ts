// The billing gate of one runChannel call. Only YouTube, the AI scorers and token
// decryption are faked; the gate, the org row and the channel row are real.

import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = await vi.hoisted(async () => (await import('../pbt-support')).createPipelineMocks());

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/crypto', () => ({ decrypt: mocks.decrypt }));
vi.mock('$lib/server/moderation', async (importOriginal) =>
	(await import('../pbt-support')).moderationMockModule(importOriginal, mocks)
);
vi.mock('$lib/server/openaiKey', () => ({ resolveOpenAiKey: mocks.resolveOpenAiKey }));
vi.mock('$lib/server/youtube', async () => (await import('../pbt-support')).youtubeMockModule(mocks));

import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channels, organizations, stripeSubscriptionPeriods } from '$lib/server/db/schema';
import '$lib/server/testarbitraries';

import type { DryRunClaim } from '$lib/server/dryRun';

import { runChannel } from './run';

const TABLES = ['moderation_actions', 'comments', 'audit_log', 'channels', 'stripe_subscription_periods', 'credit_transactions', 'organizations'];
const CHANNEL = 'UC1';
const ORG = 'org-1';
const WINDOW = '2026-01-01T00:00:00.000Z';
const OTHER_WINDOW = '2025-01-01T00:00:00.000Z';

setupTestDb(TABLES);

test('only an unpaid hosted organization is stopped, on live runs and unclaimed preview drains, before YouTube is asked', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				hosted: fc.boolean(),
				funding: fc.constantFrom('credits', 'lifetime', 'subscription', 'never paid', 'spent', 'no organization'),
				credits: fc.integer({ min: 1, max: 1000 }),
				dryEnv: fc.constantFrom('true', 'false'),
				run: fc.constantFrom('scheduled', 'preview', 'drain', 'claimed drain'),
				storedWindow: fc.constantFrom(WINDOW, OTHER_WINDOW)
			}),
			async (world) => {
				vi.restoreAllMocks();
				vi.resetAllMocks();
				await wipeTables(TABLES);
				const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
				vi.spyOn(console, 'info').mockImplementation(() => {});
				mocks.env.DRY_RUN = world.dryEnv;
				mocks.env.MODERATY_DEPLOYMENT = world.hosted ? 'official-hosted' : 'self-hosted';
				mocks.fetchNewComments.mockResolvedValue({ comments: [], nextPageToken: null, reachedCursor: true });
				const orphan = world.funding === 'no organization';
				const lease = '2099-01-01T00:00:00.000Z';
				if (!orphan) {
					await testDb().db.insert(organizations).values({
						id: ORG,
						name: 'Org',
						plan: world.funding === 'lifetime' ? 'lifetime' : 'free',
						creditsRemaining: world.funding === 'credits' ? world.credits : world.funding === 'spent' ? 0 : null
					});
				}
				if (world.funding === 'subscription') {
					await testDb().db.insert(stripeSubscriptionPeriods).values({
						orgId: ORG, subscriptionId: 'sub_1', invoiceId: 'in_1', periodKey: 'key', periodStart: '2000-01-01T00:00:00.000Z', periodEnd: '2999-01-01T00:00:00.000Z', status: 'paid'
					});
				}
				await testDb().db.insert(channels).values({
					id: CHANNEL, userId: orphan ? null : 'owner-1', orgId: orphan ? null : ORG, title: 'Channel', refreshTokenEnc: 'grant',
					leaseExpiresAt: lease, dryRunBoundary: world.storedWindow, dryRunPageToken: 'page-2'
				});
				const window = world.run === 'drain' || world.run === 'claimed drain' ? { boundary: WINDOW, pageToken: 'page-2' } : undefined;
				const claim: DryRunClaim | undefined = world.run === 'claimed drain' ? { orgId: orphan ? null : ORG, refreshTokenEnc: 'grant', leaseExpiresAt: lease } : undefined;

				const result = await runChannel(CHANNEL, { forceDryRun: world.run === 'scheduled' ? undefined : true, window, claim });

				const unpaid = world.funding === 'never paid' || world.funding === 'spent';
				const blocked = world.hosted && unpaid && (world.run === 'scheduled' || world.run === 'drain');
				expect(result.unpaid).toBe(blocked ? true : undefined);
				expect(mocks.refreshAccessToken).toHaveBeenCalledTimes(blocked ? 0 : 1);
				expect(mocks.fetchNewComments).toHaveBeenCalledTimes(blocked ? 0 : 1);
				if (blocked) expect(warn).toHaveBeenCalledWith(expect.stringContaining(ORG));
				// A refused drain is cleared so the scheduler never retries it, unless a newer window replaced it.
				const cleared = blocked && world.run === 'drain' && world.storedWindow === WINDOW;
				const row = await testDb().db.select().from(channels).where(eq(channels.id, CHANNEL)).get();
				expect([row!.dryRunBoundary, row!.dryRunPageToken]).toEqual(cleared ? [null, null] : [world.storedWindow, 'page-2']);
			}
		)
	);
});
