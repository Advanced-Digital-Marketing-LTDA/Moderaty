import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { publicToolVideoUses } from '$lib/server/db/schema';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
import { COMMENT_SEARCH_VIDEO_ALLOWANCE } from '$lib/tools/commentSearchLimits';
import { claimVideo, pacificDay, readVideoAllowance, releaseVideo, type AllowanceRequester } from './videoAllowance';

const env = vi.hoisted(() => ({ ENCRYPTION_KEY: 'test-encryption-key' }));
vi.mock('$env/dynamic/private', () => ({ env }));

setupTestDb(['public_tool_video_uses']);

const HOUR = 60 * 60 * 1000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const instant = fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2030, 0, 1) });

test('a day is a Pacific calendar day in both standard and daylight time', () => {
	fc.assert(
		fc.property(instant, instant, (a, b) => {
			// Pacific time is UTC-8 or UTC-7.
			expect([utcDay(a - 8 * HOUR), utcDay(a - 7 * HOUR)]).toContain(pacificDay(a));
			expect(pacificDay(Math.min(a, b)) <= pacificDay(Math.max(a, b))).toBe(true);
		})
	);
	// January is standard time and July daylight time: midnight falls at 08:00 and 07:00 UTC.
	fc.assert(
		fc.property(fc.integer({ min: 2026, max: 2030 }), fc.constantFrom({ month: 0, hour: 8 }, { month: 6, hour: 7 }), fc.integer({ min: 2, max: 28 }), (year, { month, hour }, date) => {
			const midnight = Date.UTC(year, month, date, hour);
			expect(pacificDay(midnight)).toBe(utcDay(midnight));
			expect(pacificDay(midnight - 1)).toBe(utcDay(midnight - 24 * HOUR));
		})
	);
});

const ADDRESSES = ['203.0.113.7', '198.51.100.9'];
const ACCOUNTS = ['user-ann', 'user-ben'];
const requesterArb: fc.Arbitrary<AllowanceRequester> = fc.record({
	clientAddress: fc.constantFrom(...ADDRESSES),
	account: fc.option(fc.record({ userId: fc.constantFrom(...ACCOUNTS), paid: fc.boolean() }))
});
const video = fc.nat(39).map((n) => `video${String(n).padStart(6, '0')}`);
// Mostly short gaps, sometimes past midnight.
const gap = fc.oneof({ weight: 6, arbitrary: fc.nat(60_000) }, { weight: 1, arbitrary: fc.integer({ min: 12 * HOUR, max: 40 * HOUR }) });
const stepArb = fc.record({
	kind: fc.constantFrom('claim' as const, 'claim' as const, 'claim' as const, 'release' as const, 'read' as const),
	who: requesterArb,
	videos: fc.oneof({ weight: 5, arbitrary: fc.array(video, { minLength: 1, maxLength: 1 }) }, { weight: 1, arbitrary: fc.uniqueArray(video, { minLength: 10, maxLength: 30 }) }),
	gap
});

/** Whose count this is and how large it may grow. An account keeps one count whatever it pays. */
function countOf(who: AllowanceRequester) {
	const tier = !who.account ? 'visitor' : who.account.paid ? 'paid' : 'free';
	return { key: who.account ? `account ${who.account.userId}` : `visitor ${who.clientAddress}`, tier, limit: COMMENT_SEARCH_VIDEO_ALLOWANCE[tier] };
}

test('each requester gets its tier of different videos per Pacific day, counted once and given back on release', async () => {
	await fc.assert(
		fc.asyncProperty(instant, fc.array(stepArb, { minLength: 1, maxLength: 20 }), async (start, steps) => {
			await wipeTables(['public_tool_video_uses']);
			const db = testDb().db;
			const used = new Map<string, Set<string>>();
			let now = start;
			for (const step of steps) {
				now += step.gap;
				const day = pacificDay(now);
				const { key, tier, limit } = countOf(step.who);
				const set = used.get(`${key} ${day}`) ?? new Set<string>();
				used.set(`${key} ${day}`, set);
				for (const id of step.videos) {
					if (step.kind === 'claim') {
						const allowed = set.has(id) || set.size < limit;
						if (allowed) set.add(id);
						expect(await claimVideo(db, step.who, id, now)).toEqual({ allowed, allowance: { used: set.size, limit, tier } });
					} else if (step.kind === 'release') {
						set.delete(id);
						await releaseVideo(db, step.who, id, now);
					}
					expect(await readVideoAllowance(db, step.who, now)).toEqual({ used: set.size, limit, tier });
				}
			}
			const stored = await db.select().from(publicToolVideoUses).all();
			const text = JSON.stringify(stored);
			for (const secret of [...ADDRESSES, ...ACCOUNTS]) expect(text).not.toContain(secret);
		}),
		{ numRuns: 100 }
	);
});

test('what is stored for a requester depends on the deployment key', async () => {
	const secretKey = fc.stringMatching(/^[A-Za-z0-9]{16,40}$/);
	const storedUnder = async (key: string, who: AllowanceRequester, now: number) => {
		await wipeTables(['public_tool_video_uses']);
		env.ENCRYPTION_KEY = key;
		await claimVideo(testDb().db, who, 'video000001', now);
		return (await testDb().db.select().from(publicToolVideoUses).all()).map((row) => row.subjectHash);
	};
	const original = env.ENCRYPTION_KEY;
	try {
		await fc.assert(
			fc.asyncProperty(fc.uniqueArray(secretKey, { minLength: 2, maxLength: 2 }), requesterArb, instant, async ([first, second], who, now) => {
				const hashes = await storedUnder(first, who, now);
				expect(hashes).toHaveLength(1);
				expect(await storedUnder(first, who, now)).toEqual(hashes);
				expect(await storedUnder(second, who, now)).not.toEqual(hashes);
			}),
			{ numRuns: 100 }
		);
	} finally {
		env.ENCRYPTION_KEY = original;
	}
});

test('each claim sweeps a bounded batch of past rows until none is left, and none of the day it claims in', async () => {
	const backlog = fc.oneof(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 101, max: 130 }));
	await fc.assert(
		fc.asyncProperty(instant, fc.integer({ min: 25, max: 100 }), backlog, requesterArb, async (now, hours, past, who) => {
			await wipeTables(['public_tool_video_uses']);
			const db = testDb().db;
			const later = now + hours * HOUR;
			await db.insert(publicToolVideoUses).values(Array.from({ length: past }, (_, n) => ({ scope: 'comment-search-visitor', subjectHash: `past-${n}`, day: pacificDay(now), videoId: 'video000000' })));
			let left = past;
			let batch = 0;
			for (let claim = 0; left > 0; claim++) {
				await claimVideo(db, who, `video99999${claim}`, later);
				const stored = await db.select().from(publicToolVideoUses).all();
				const remaining = stored.filter((row) => row.day !== pacificDay(later)).length;
				batch ||= past - remaining;
				expect(batch).toBeGreaterThan(0);
				expect(batch).toBeLessThanOrEqual(100);
				expect(remaining).toBe(Math.max(0, left - batch));
				expect(stored).toHaveLength(remaining + Math.min(claim + 1, countOf(who).limit));
				left = remaining;
			}
		}),
		{ numRuns: 100 }
	);
});

test('parallel claims never take more than the allowance', async () => {
	await fc.assert(
		fc.asyncProperty(instant, requesterArb, fc.uniqueArray(video, { minLength: 1, maxLength: 35 }), async (now, who, videos) => {
			await wipeTables(['public_tool_video_uses']);
			const db = testDb().db;
			const results = await Promise.all(videos.map((id) => claimVideo(db, who, id, now)));
			expect(results.filter((result) => result.allowed)).toHaveLength(Math.min(videos.length, countOf(who).limit));
		}),
		{ numRuns: 100 }
	);
});
