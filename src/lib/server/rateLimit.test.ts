import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { publicToolRateLimits } from '$lib/server/db/schema';
import { idArb } from './testarbitraries';
import { consumeRateLimit, visitorHash, type RateLimitRule } from './rateLimit';

const env = vi.hoisted(() => ({ ENCRYPTION_KEY: 'test-encryption-key' as string | undefined }));
vi.mock('$env/dynamic/private', () => ({ env }));

const TABLES = ['public_tool_rate_limits'];
setupTestDb(TABLES);
afterEach(() => { env.ENCRYPTION_KEY = 'test-encryption-key'; });

const START = Date.parse('2026-12-07T12:00:00.000Z');
const WINDOW = 10_000;
const rows = () => testDb().db.select().from(publicToolRateLimits).all();
const ruleOf = (scope: string, limit: number): RateLimitRule => ({ scope, limit, windowMs: WINDOW });

test('each visitor gets the limit per tool and window, then waits out the window they started, and no address is stored', async () => {
	const callArb = fc.record({ address: fc.constantFrom('203.0.113.7', '198.51.100.2', '2001:db8::1'), scope: fc.constantFrom('tool-a', 'tool-b'), wait: fc.oneof(fc.constantFrom(0, 0, 1, WINDOW - 1, WINDOW), fc.nat({ max: WINDOW / 2 })) });
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.array(callArb, { minLength: 1, maxLength: 14, size: 'max' }), async (limit, calls) => {
			await wipeTables(TABLES);
			const windows = new Map<string, { scope: string; address: string; start: number; count: number }>();
			let now = START;
			for (const { address, scope, wait } of calls) {
				now += wait;
				for (const [key, { start }] of windows) if (now - start >= WINDOW) windows.delete(key);
				const key = `${scope}|${address}`;
				const open = windows.get(key) ?? { scope, address, start: now, count: 0 };
				windows.set(key, { ...open, count: open.count + 1 });

				const result = await consumeRateLimit(testDb().db, ruleOf(scope, limit), address, now);

				const secondsLeft = (open.start + WINDOW - now) / 1000;
				if (open.count < limit) expect(result).toEqual({ allowed: true, retryAfterSeconds: 0 });
				else {
					expect(result.allowed).toBe(false);
					// Whole seconds, never short of the reset and never a second too long.
					expect(Number.isInteger(result.retryAfterSeconds)).toBe(true);
					expect(result.retryAfterSeconds - secondsLeft).toBeGreaterThanOrEqual(0);
					expect(result.retryAfterSeconds - secondsLeft).toBeLessThan(1);
				}
				// Only open windows are kept, under a keyed hash.
				const expected = [...windows.values()].map((window) => ({ scope: window.scope, visitorHash: visitorHash(window.address), windowStart: new Date(window.start).toISOString(), count: window.count }));
				const stored = await rows();
				expect(stored).toHaveLength(expected.length);
				expect(stored).toEqual(expect.arrayContaining(expected));
				expect(JSON.stringify(stored)).not.toContain(address);
			}
		})
	);
});

test('one call clears a bounded batch of ended windows, and a returning visitor left behind still starts afresh', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 45, max: 60 }), async (ended) => {
			await wipeTables(TABLES);
			const old = new Date(START - WINDOW).toISOString();
			const visitors = Array.from({ length: ended }, (_, index) => `10.0.0.${index}`);
			await testDb().db.insert(publicToolRateLimits).values(visitors.map((address) => ({ scope: 'tool-a', visitorHash: visitorHash(address), windowStart: old, count: 99 })));
			for (const address of visitors.slice(-3)) expect(await consumeRateLimit(testDb().db, ruleOf('tool-a', 1), address, START)).toEqual({ allowed: true, retryAfterSeconds: 0 });
			expect((await rows()).every(({ windowStart, count }) => windowStart === new Date(START).toISOString() && count === 1)).toBe(true);

			await wipeTables(TABLES);
			await testDb().db.insert(publicToolRateLimits).values(visitors.map((address) => ({ scope: 'tool-a', visitorHash: visitorHash(address), windowStart: old, count: 99 })));
			await consumeRateLimit(testDb().db, ruleOf('tool-a', 1), 'newcomer', START);
			expect(await rows()).toHaveLength(1 + Math.max(0, ended - 50));
		}),
		{ numRuns: 100 }
	);
});

test('a visitor hash is a stable digest that changes with the address and with the key', () => {
	fc.assert(
		fc.property(fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 2, maxLength: 2 }), fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 2, maxLength: 2 }), (addresses, keys) => {
			const hashes = keys.flatMap((key) => {
				env.ENCRYPTION_KEY = key;
				return addresses.map((address) => {
					expect(visitorHash(address)).toBe(visitorHash(address));
					return visitorHash(address);
				});
			});
			expect(new Set(hashes).size).toBe(4);
			for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
		})
	);
});

test('without a key or an address nothing is counted', async () => {
	await fc.assert(
		fc.asyncProperty(idArb, fc.integer({ min: 1, max: 20 }), fc.ipV4(), fc.constantFrom(undefined, ''), async (scope, limit, address, key) => {
			env.ENCRYPTION_KEY = 'test-encryption-key';
			await expect(consumeRateLimit(testDb().db, ruleOf(scope, limit), '', START)).rejects.toThrow('client address is required');
			env.ENCRYPTION_KEY = key;
			await expect(consumeRateLimit(testDb().db, ruleOf(scope, limit), address, START)).rejects.toThrow('ENCRYPTION_KEY is required');
			expect(await rows()).toEqual([]);
		})
	);
});
