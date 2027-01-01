import fc from 'fast-check';
import { asc } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setupTestDb, statementSql, testDb, wipeTables } from './testdb';
import { channels, cronWorkloadState, feedbackDigests } from './db/schema';
import { claimCronWorkload, PREVIEW_PENDING_STALE_MS, releaseCronWorkload } from './cronWorkload';
import { withTestTrigger } from './cronTestSupport';
import './testarbitraries';

const TABLES = ['channels', 'feedback_digests', 'cron_workload_state'];
setupTestDb(TABLES);

const START = Date.parse('2026-09-01T12:00:00.000Z');
const LEASE = 10 * 60_000;
const iso = (offset: number) => new Date(Date.now() + offset).toISOString();
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START }); });
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const claimNow = () => claimCronWorkload(Date.now() + 20_000, () => {});
const world = async () => ({
	channels: await testDb().db.select().from(channels).orderBy(asc(channels.id)),
	digests: await testDb().db.select().from(feedbackDigests).orderBy(asc(feedbackDigests.id)),
	turn: (await testDb().db.select().from(cronWorkloadState).get())?.nextWorkload ?? 'preview'
});

const channelArb = fc.record({ active: fc.constantFrom(1, 1, 1, 0), lease: fc.constantFrom(null, null, null, -1, 0, 1), ran: fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }) });
const digestArb = fc.record({ on: fc.nat({ max: 3 }), status: fc.constantFrom('dry-run-pending', 'dry-run-pending', 'dry-run-pending', 'complete', 'dry-run-failed'), attempted: fc.constantFrom(null, null, 0, PREVIEW_PENDING_STALE_MS, PREVIEW_PENDING_STALE_MS + 1) });
const worldArb = fc.record({ channels: fc.array(channelArb, { minLength: 1, maxLength: 4 }), digests: fc.array(digestArb, { maxLength: 4 }), turn: fc.constantFrom(undefined, 'preview', 'live') });
type Seed = typeof worldArb extends fc.Arbitrary<infer T> ? T : never;

async function arrange({ channels: rows, digests, turn }: Seed) {
	await wipeTables(TABLES);
	await testDb().db.insert(channels).values(rows.map(({ active, lease, ran }, index) => ({ id: `UC${index}`, title: 'Channel', refreshTokenEnc: 'enc', active, leaseExpiresAt: lease === null ? null : iso(lease), lastRunAt: ran === null ? null : iso(-ran * 60_000) })));
	if (digests.length) await testDb().db.insert(feedbackDigests).values(digests.map(({ on, status, attempted }, index) => ({ id: index + 1, channelId: `UC${on}`, windowStart: iso(-1e9), windowEnd: iso(0), status, attemptedAt: attempted === null ? null : iso(-attempted) })));
	if (turn) await testDb().db.insert(cronWorkloadState).values({ id: 1, nextWorkload: turn });
}
/** Two free channels, one of them with a preview waiting: both kinds of work compete. */
const rivalArb: fc.Arbitrary<Seed> = fc.tuple(fc.nat(1), fc.tuple(channelArb, channelArb)).map(([on, rows]) => ({
	channels: rows.map((row) => ({ ...row, active: 1, lease: null })), digests: [{ on, status: 'dry-run-pending', attempted: null }], turn: undefined
}));

test('each claim takes the oldest free work, alternating previews and live runs only while both wait, and leases just that channel', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, fc.array(fc.constantFrom('crash', 'release', 'wait out the lease'), { maxLength: 4 }), async (seeded, endings) => {
			vi.setSystemTime(START);
			await arrange(seeded);
			for (const ending of [...endings, 'crash']) {
				const before = await world();
				const free = before.channels.filter(({ active, leaseExpiresAt }) => active === 1 && (leaseExpiresAt === null || Date.parse(leaseExpiresAt) < Date.now()));
				const live = free.toSorted((a, b) => (a.lastRunAt ?? '').localeCompare(b.lastRunAt ?? '') || a.id.localeCompare(b.id))[0];
				// A preview that never finished its first attempt in time is a dead run, not waiting work.
				const digest = before.digests.find(({ channelId, status, attemptedAt }) => status === 'dry-run-pending' && free.some(({ id }) => id === channelId) && (attemptedAt === null || Date.now() - Date.parse(attemptedAt) <= PREVIEW_PENDING_STALE_MS));

				const claim = await claimNow();

				if (!live) {
					expect(claim).toEqual({ kind: 'none' });
					expect(await world()).toEqual(before);
					break;
				}
				const kind = digest && before.turn === 'preview' ? 'preview' : 'live';
				const channel = kind === 'preview' ? before.channels.find(({ id }) => id === digest!.channelId)! : live;
				const leaseExpiresAt = iso(LEASE);
				expect(claim).toEqual({ kind, channel, leaseExpiresAt, nowIso: iso(0), ...(kind === 'preview' ? { digest } : {}) });
				const leased = {
					channels: before.channels.map((row) => (row.id === channel.id ? { ...row, leaseExpiresAt } : row)),
					// The first attempt starts the clock; a retry does not restart it.
					digests: before.digests.map((row) => (kind === 'preview' && row.id === digest!.id ? { ...row, attemptedAt: row.attemptedAt ?? iso(0) } : row)),
					turn: digest ? (kind === 'preview' ? 'live' : 'preview') : before.turn
				};
				expect(await world()).toEqual(leased);
				if (ending === 'release') {
					await releaseCronWorkload(claim as never);
					expect(await world()).toEqual({ ...leased, channels: leased.channels.map((row) => (row.id === channel.id ? { ...row, leaseExpiresAt: null } : row)) });
				}
				if (ending === 'wait out the lease') vi.setSystemTime(Date.now() + LEASE + 1);
			}
		}),
		{ numRuns: 300 }
	);
});

test('claims made at the same moment never share a channel or both spend the contested turn', async () => {
	await fc.assert(
		fc.asyncProperty(rivalArb, async (world_) => {
			await arrange(world_);
			const claims = await Promise.all([claimNow(), claimNow()]);
			expect(claims.map(({ kind }) => kind).toSorted()).toEqual(['live', 'preview']);
			expect(new Set(claims.map((claim) => ('channel' in claim ? claim.channel.id : null))).size).toBe(2);
			// The second claim met live work alone, so the turn is still the one the first claim set.
			expect((await world()).turn).toBe('live');
			expect(await claimNow()).toEqual({ kind: 'none' });
		}),
		{ numRuns: 100 }
	);
});

test('a claim that fails at any write or loses its channel leaves everything as it was', async () => {
	await fc.assert(
		fc.asyncProperty(rivalArb, fc.constantFrom('channels', 'feedback_digests', 'cron_workload_state', 'lost'), async (world_, broken) => {
			await arrange(world_);
			const before = await world();
			const trigger = broken === 'lost' ? 'BEFORE UPDATE ON channels BEGIN SELECT RAISE(IGNORE); END' : `BEFORE UPDATE ON ${broken} BEGIN SELECT RAISE(ABORT, 'write refused'); END`;
			await withTestTrigger('stop_claim', trigger, async () => {
				if (broken === 'lost') expect(await claimNow()).toMatchObject({ kind: 'claim-lost' });
				else await expect(claimNow()).rejects.toMatchObject({ cause: { message: expect.stringContaining('write refused') } });
			});
			expect(await world()).toEqual(before);
			expect((await claimNow()).kind).toBe('preview');
		}),
		{ numRuns: 100 }
	);
});

test('a claim whose time runs out after any step before the lease is taken changes nothing', async () => {
	const deadline = START + 20_000;
	const { client } = testDb();
	const begin = client.transaction.bind(client);
	const reached = new Set<boolean>();
	await fc.assert(
		// A claim runs far fewer statements than this, so the larger draws see it through.
		fc.asyncProperty(fc.integer({ min: 0, max: 30 }), rivalArb, async (steps, world_) => {
			vi.setSystemTime(START);
			await arrange(world_);
			const before = await world();
			vi.setSystemTime(steps === 0 ? deadline : START);
			let [taken, leased] = [0, false];
			const spy = vi.spyOn(client, 'transaction').mockImplementation(async (...args) => {
				const tx = await begin(...args);
				const execute = tx.execute.bind(tx);
				tx.execute = async (statement) => {
					if (/^update "channels"/.test(statementSql(statement))) {
						expect(Date.now()).toBeLessThan(deadline);
						leased = true;
					}
					const result = await execute(statement);
					if (++taken === steps) vi.setSystemTime(deadline);
					return result;
				};
				return tx;
			});
			const claim = await claimCronWorkload(deadline, () => {});
			spy.mockRestore();
			vi.setSystemTime(START);
			reached.add(leased);
			if (leased) {
				expect(claim.kind).toBe('preview');
				expect(steps).toBeGreaterThan(1);
			} else {
				expect(claim).toEqual({ kind: 'budget-exhausted' });
				expect(await world()).toEqual(before);
			}
		}),
		{ numRuns: 300 }
	);
	expect(reached).toEqual(new Set([true, false]));
});

test('releasing a claim never frees a channel that has since been claimed again', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(null, 1, LEASE, 2 * LEASE), rivalArb, async (successor, world_) => {
			vi.setSystemTime(START);
			await arrange(world_);
			const claim = await claimNow();
			await testDb().db.update(channels).set({ leaseExpiresAt: successor === null ? null : iso(LEASE + successor) });
			const before = await world();
			await releaseCronWorkload(claim as never);
			expect(await world()).toEqual(before);
		}),
		{ numRuns: 100 }
	);
});
