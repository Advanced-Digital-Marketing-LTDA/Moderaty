import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import './testarbitraries';
import { youtubeQuotaUsage } from '$lib/server/db/schema';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { youtubeEndpoint } from './youtube';
import { flushYoutubeUnits, isQuotaFailure, markQuotaExhausted, pacificDay, readQuotaExhaustedToday, readYoutubeUnitsToday, recordYoutubeUnits, type YoutubeEndpoint } from './quota';

setupTestDb(['youtube_quota_usage']);

// Google's published prices and the request each one bills.
const PRICES: [method: string, path: string, endpoint: YoutubeEndpoint, units: number][] = [
	['GET', '/commentThreads', 'commentThreads.list', 1],
	['GET', '/comments', 'comments.list', 1],
	['GET', '/channels', 'channels.list', 1],
	['GET', '/videos', 'videos.list', 1],
	['POST', '/comments/setModerationStatus', 'comments.setModerationStatus', 50],
	['DELETE', '/comments', 'comments.delete', 50]
];

const HOUR = 3_600_000;
/** US Pacific time: UTC-7 from 10:00 UTC on March's second Sunday to 09:00 UTC on November's first, else UTC-8. */
function pacificDate(instant: number): string {
	const year = new Date(instant).getUTCFullYear();
	const sunday = (month: number, nth: number) => 1 + ((7 - new Date(Date.UTC(year, month, 1)).getUTCDay()) % 7) + 7 * (nth - 1);
	const summer = instant >= Date.UTC(year, 2, sunday(2, 2), 10) && instant < Date.UTC(year, 10, sunday(10, 1), 9);
	return new Date(instant - (summer ? 7 : 8) * HOUR).toISOString().slice(0, 10);
}
// Any instant, with extra weight on the hours around Pacific midnight and the clock changes.
const instantArb = fc.oneof(
	fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2040, 0, 1) }),
	fc.record({ day: fc.integer({ min: 18_000, max: 25_000 }), hour: fc.constantFrom(6, 7, 8, 9, 10), offset: fc.constantFrom(-1, 0, 1) }).map(({ day, hour, offset }) => day * 24 * HOUR + hour * HOUR + offset)
);

const rows = () => testDb().db.select().from(youtubeQuotaUsage).all();
const totals = async () => new Map((await rows()).map((row) => [row.day, row.units]));
async function reset() {
	// Units recorded earlier are still pending in memory.
	await flushYoutubeUnits(testDb().db);
	await wipeTables(['youtube_quota_usage']);
}
beforeEach(async () => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
	await reset();
});

test('each request is billed at its published price, and a request with no price is refused', () => {
	fc.assert(
		fc.property(fc.constantFrom(...PRICES), fc.stringMatching(/^[a-z]{1,6}=[a-z]{1,6}$/), fc.boolean(), ([method, path, endpoint], query, lower) => {
			expect(youtubeEndpoint(lower ? method.toLowerCase() : method, `${path}?${query}`)).toBe(endpoint);
			const other = `${path}/extra`;
			expect(() => youtubeEndpoint(method, `${other}?${query}`)).toThrow(other);
		})
	);
});

test('a day is the calendar date in Pacific time, clock changes included', () => {
	fc.assert(
		fc.property(instantArb, (instant) => {
			expect(pacificDay(instant)).toBe(pacificDate(instant));
		}),
		{ numRuns: 500 }
	);
});

const callArb = fc.record({ price: fc.constantFrom(...PRICES), instant: instantArb, flush: fc.boolean() });

test('however calls and flushes interleave, each day holds the price of its own calls once', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(callArb, { maxLength: 12 }), fc.nat(5000), async (calls, stored) => {
			await reset();
			const now = Date.UTC(2030, 5, 1, 12);
			await testDb().db.insert(youtubeQuotaUsage).values({ day: pacificDate(now), units: stored });
			const expected = new Map([[pacificDate(now), stored]]);
			const flushes: Promise<void>[] = [];
			for (const { price, instant, flush } of [...calls, { price: PRICES[0], instant: now, flush: false }]) {
				recordYoutubeUnits(price[2], instant);
				expected.set(pacificDate(instant), (expected.get(pacificDate(instant)) ?? 0) + price[3]);
				// Not awaited, so flushes overlap.
				if (flush) flushes.push(flushYoutubeUnits(testDb().db));
			}
			await Promise.all(flushes);
			// Units still pending count towards today before they are stored.
			if (flushes.length === 0) await expect(readYoutubeUnitsToday(testDb().db, now)).resolves.toBe(expected.get(pacificDate(now)));
			await flushYoutubeUnits(testDb().db);
			expect(await totals()).toEqual(expected);
			await expect(readYoutubeUnitsToday(testDb().db, now)).resolves.toBe(expected.get(pacificDate(now)));
		}),
		{ numRuns: 100 }
	);
});

test('a flush with nothing pending writes nothing, and a failed flush keeps the units for the next', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...PRICES), instantArb, async ([, , endpoint, units], instant) => {
			await reset();
			await flushYoutubeUnits(testDb().db);
			expect(await rows()).toEqual([]);
			recordYoutubeUnits(endpoint, instant);
			const insert = vi.spyOn(testDb().db, 'insert').mockImplementationOnce(() => {
				throw new Error('database unavailable');
			});
			await expect(flushYoutubeUnits(testDb().db)).rejects.toThrow('database unavailable');
			insert.mockRestore();
			await flushYoutubeUnits(testDb().db);
			expect(await totals()).toEqual(new Map([[pacificDate(instant), units]]));
		}),
		{ numRuns: 100 }
	);
});

test('a quota refusal holds for the rest of its Pacific day only, is logged, and leaves the units', async () => {
	await fc.assert(
		fc.asyncProperty(instantArb, instantArb, fc.option(fc.nat(5000), { nil: null }), async (refused, asked, units) => {
			await reset();
			vi.mocked(console.error).mockClear();
			if (units !== null) await testDb().db.insert(youtubeQuotaUsage).values({ day: pacificDate(refused), units });
			await expect(readQuotaExhaustedToday(testDb().db, refused)).resolves.toBe(false);
			await markQuotaExhausted(testDb().db, refused);
			expect(console.error).toHaveBeenCalledTimes(1);
			expectInformativeLogs(console.error);
			await expect(readQuotaExhaustedToday(testDb().db, refused)).resolves.toBe(true);
			await expect(readQuotaExhaustedToday(testDb().db, asked)).resolves.toBe(pacificDate(asked) === pacificDate(refused));
			const row = await testDb().db.select().from(youtubeQuotaUsage).where(eq(youtubeQuotaUsage.day, pacificDate(refused))).get();
			expect(row).toEqual({ day: pacificDate(refused), units: units ?? 0, exhaustedAt: new Date(refused).toISOString() });
		}),
		{ numRuns: 100 }
	);
});

test('only an error naming a spent quota or rate budget is a quota failure', () => {
	const reasons = ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'];
	fc.assert(
		fc.property(fc.constantFrom(...reasons), fc.stringMatching(/^[a-z .:{}"]{0,30}$/), fc.constantFrom('badRequest', 'forbidden', 'processingFailure'), (reason, detail, other) => {
			expect(isQuotaFailure(new Error(`${detail}${reason}${detail}`))).toBe(true);
			expect(isQuotaFailure(new Error(`${detail}${other}`))).toBe(false);
			expect(isQuotaFailure(reason)).toBe(false);
		})
	);
});
