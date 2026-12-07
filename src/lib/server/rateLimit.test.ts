import { describe, expect, test, vi } from 'vitest';
import { publicToolRateLimits } from '$lib/server/db/schema';
import { setupTestDb, testDb } from '$lib/server/testdb';
import { consumeRateLimit, visitorHash, type RateLimitRule } from './rateLimit';

const env = vi.hoisted(() => ({ ENCRYPTION_KEY: 'test-encryption-key' as string | undefined }));
vi.mock('$env/dynamic/private', () => ({ env }));

setupTestDb(['public_tool_rate_limits']);

const RULE: RateLimitRule = { scope: 'test-tool', limit: 3, windowMs: 60_000 };
const T0 = Date.parse('2026-12-07T12:00:00.000Z');

async function rows() {
	return testDb().db.select().from(publicToolRateLimits).all();
}

describe('consumeRateLimit', () => {
	test('allows up to the limit in one window, then refuses with the seconds left', async () => {
		const db = testDb().db;
		for (let i = 0; i < 3; i++) expect(await consumeRateLimit(db, RULE, '203.0.113.7', T0 + i * 1000)).toEqual({ allowed: true, retryAfterSeconds: 0 });
		expect(await consumeRateLimit(db, RULE, '203.0.113.7', T0 + 15_000)).toEqual({ allowed: false, retryAfterSeconds: 45 });
		expect(await consumeRateLimit(db, RULE, '203.0.113.7', T0 + 59_500)).toEqual({ allowed: false, retryAfterSeconds: 1 });
	});

	test('a new window starts once the old one has run its length', async () => {
		const db = testDb().db;
		for (let i = 0; i < 4; i++) await consumeRateLimit(db, RULE, '203.0.113.7', T0);
		expect(await consumeRateLimit(db, RULE, '203.0.113.7', T0 + 60_000)).toEqual({ allowed: true, retryAfterSeconds: 0 });
		const [row] = await rows();
		expect(row).toMatchObject({ count: 1, windowStart: new Date(T0 + 60_000).toISOString() });
	});

	test('visitors and tools are counted apart', async () => {
		const db = testDb().db;
		for (let i = 0; i < 3; i++) await consumeRateLimit(db, RULE, '203.0.113.7', T0);
		expect((await consumeRateLimit(db, RULE, '198.51.100.2', T0)).allowed).toBe(true);
		expect((await consumeRateLimit(db, { ...RULE, scope: 'other-tool' }, '203.0.113.7', T0)).allowed).toBe(true);
		expect((await consumeRateLimit(db, RULE, '203.0.113.7', T0)).allowed).toBe(false);
	});

	test('stores an HMAC of the address, never the address itself', async () => {
		await consumeRateLimit(testDb().db, RULE, '203.0.113.7', T0);
		const [row] = await rows();
		expect(row.visitorHash).toMatch(/^[0-9a-f]{64}$/);
		expect(row.visitorHash).toBe(visitorHash('203.0.113.7'));
		expect(JSON.stringify(row)).not.toContain('203.0.113.7');
	});

	test('sweeps rows whose window ended, keeping open windows', async () => {
		const db = testDb().db;
		await consumeRateLimit(db, RULE, '198.51.100.1', T0);
		await consumeRateLimit(db, RULE, '198.51.100.2', T0 + 30_000);
		await consumeRateLimit(db, RULE, '198.51.100.3', T0 + 61_000);
		const hashes = (await rows()).map((row) => row.visitorHash).sort();
		expect(hashes).toEqual([visitorHash('198.51.100.2'), visitorHash('198.51.100.3')].sort());
	});
});

describe('visitorHash', () => {
	test('depends on the key, so the table cannot be reversed without it', () => {
		const first = visitorHash('203.0.113.7');
		env.ENCRYPTION_KEY = 'another-key';
		try {
			expect(visitorHash('203.0.113.7')).not.toBe(first);
		} finally {
			env.ENCRYPTION_KEY = 'test-encryption-key';
		}
	});

	test('fails loudly without ENCRYPTION_KEY or an address', () => {
		env.ENCRYPTION_KEY = undefined;
		try {
			expect(() => visitorHash('203.0.113.7')).toThrow('ENCRYPTION_KEY is required');
		} finally {
			env.ENCRYPTION_KEY = 'test-encryption-key';
		}
		expect(() => visitorHash('')).toThrow('client address is required');
	});
});
