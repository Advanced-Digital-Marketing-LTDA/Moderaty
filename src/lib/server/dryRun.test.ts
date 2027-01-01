import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';

import { setupTestDb, testDb, wipeTables } from './testdb';
import { expectInformativeLogs } from './testlogs';
import { futureIsoArb, idArb, pastIsoArb } from './testarbitraries';
import { channels } from './db/schema';
import { channelMatchesClaim, claimDryRun, hasUsedDryRun } from './dryRun';

setupTestDb(['channels']);

const NOW = Date.now();
const FEATURES = ['moderation', 'feedback'] as const;
const usedArb = fc.option(pastIsoArb(NOW), { nil: null, freq: 2 });
const worldArb = fc.record({
	row: fc.constantFrom('present', 'present', 'present', 'present', 'foreign', 'missing'),
	active: fc.constantFrom(1, 1, 1, 0),
	moderationDryRunUsedAt: usedArb,
	feedbackDryRunUsedAt: usedArb,
	lease: fc.oneof(fc.record({ held: fc.constant(false), at: fc.option(pastIsoArb(NOW), { nil: null }) }), fc.record({ held: fc.constant(true), at: futureIsoArb(NOW + 60_000) })),
	feature: fc.constantFrom(...FEATURES),
	refreshTokenEnc: idArb
});
type World = typeof worldArb extends fc.Arbitrary<infer T> ? T : never;

const usedColumn = (feature: (typeof FEATURES)[number]) => (feature === 'moderation' ? 'moderationDryRunUsedAt' : 'feedbackDryRunUsedAt');
const rowOf = (id: string) => testDb().db.select().from(channels).where(eq(channels.id, id)).get();

async function arrange(world: World) {
	await wipeTables(['channels']);
	const { active, moderationDryRunUsedAt, feedbackDryRunUsedAt, refreshTokenEnc } = world;
	const row = { userId: 'user-1', title: 'Channel', refreshTokenEnc, active, moderationDryRunUsedAt, feedbackDryRunUsedAt, leaseExpiresAt: world.lease.at };
	if (world.row !== 'missing') await testDb().db.insert(channels).values({ ...row, id: 'UC1', orgId: world.row === 'foreign' ? 'org-2' : 'org-1' });
	await testDb().db.insert(channels).values({ ...row, id: 'UC2', orgId: 'org-1' });
}

test('a claim is granted once per feature to an active, free channel of the caller, and every refusal changes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, async (world) => {
			vi.restoreAllMocks();
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			await arrange(world);
			const [before, neighbour] = [await rowOf('UC1'), await rowOf('UC2')];
			const visible = world.row === 'present';
			const used = world[usedColumn(world.feature)] !== null;
			expect(await hasUsedDryRun('UC1', 'org-1', world.feature)).toBe(visible && used);

			const startedAt = Date.now();
			const claim = await claimDryRun('UC1', 'org-1', world.feature);

			const after = await rowOf('UC1');
			expect(await rowOf('UC2')).toEqual(neighbour);
			if (visible && !used && world.active === 1 && !world.lease.held) {
				if (!('lease' in claim)) throw new Error('expected the claim to be granted');
				expect(Date.parse(claim.lease)).toBeGreaterThan(startedAt);
				// The lease is short: a crashed preview cannot lock the channel for long.
				expect(Date.parse(claim.lease)).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
				expect(after).toEqual({ ...before, leaseExpiresAt: claim.lease, [usedColumn(world.feature)]: expect.any(String) });
				expect(await hasUsedDryRun('UC1', 'org-1', world.feature)).toBe(true);
				expect(channelMatchesClaim(after!, claim.identity)).toBe(true);
				expect(claim.identity).toEqual({ orgId: 'org-1', refreshTokenEnc: world.refreshTokenEnc, leaseExpiresAt: claim.lease });
				expect(warn).not.toHaveBeenCalled();
			} else {
				expect(after).toEqual(before);
				expect(claim).toMatchObject({ status: visible ? 409 : 404 });
				if (!('error' in claim)) throw new Error('expected the claim to be refused');
				// The owner learns which of the reasons applies, most lasting first.
				if (visible) expect(claim.error).toMatch(used ? new RegExp(`${world.feature} dry run per channel`) : world.active === 1 ? /busy/ : /paused/);
				else expect(claim.error).toMatch(/not found/);
				expectInformativeLogs(warn);
				expect(warn.mock.calls).toEqual([[expect.any(String), { channelId: 'UC1', feature: world.feature, status: claim.status }]]);
			}
		})
	);
});

test('any number of concurrent claimants produces exactly one winner', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.constantFrom(...FEATURES), async (claimants, feature) => {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
			await wipeTables(['channels']);
			await testDb().db.insert(channels).values({ id: 'UC1', userId: 'user-1', orgId: 'org-1', title: 'Channel', refreshTokenEnc: 'enc' });
			const claims = await Promise.all(Array.from({ length: claimants }, () => claimDryRun('UC1', 'org-1', feature)));
			expect(claims.filter((claim) => 'lease' in claim)).toHaveLength(1);
			expect(claims.filter((claim) => 'status' in claim && claim.status === 409)).toHaveLength(claimants - 1);
		}),
		{ numRuns: 100 }
	);
});

test('a claim stops matching as soon as the organization, the connection or the lease changes', () => {
	const claimArb = fc.record({ orgId: fc.option(idArb, { nil: null }), refreshTokenEnc: idArb, leaseExpiresAt: futureIsoArb(NOW) });
	fc.assert(
		fc.property(claimArb, fc.constantFrom('orgId', 'refreshTokenEnc', 'leaseExpiresAt'), (claim, field) => {
			expect(channelMatchesClaim({ ...claim }, claim)).toBe(true);
			expect(channelMatchesClaim({ ...claim, [field]: `${claim[field as keyof typeof claim]}x` }, claim)).toBe(false);
		})
	);
});
