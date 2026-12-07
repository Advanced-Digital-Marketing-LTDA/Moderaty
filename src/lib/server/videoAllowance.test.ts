import { describe, expect, test, vi } from 'vitest';
import { publicToolVideoUses } from '$lib/server/db/schema';
import { setupTestDb, testDb } from '$lib/server/testdb';
import { visitorHash } from './rateLimit';
import { claimVideo, pacificDay, readVideoAllowance, releaseVideo, type AllowanceRequester } from './videoAllowance';

const env = vi.hoisted(() => ({ ENCRYPTION_KEY: 'test-encryption-key' }));
vi.mock('$env/dynamic/private', () => ({ env }));

setupTestDb(['public_tool_video_uses']);

// 12:00 UTC on 7 December is 04:00 Pacific (PST, UTC-8).
const T0 = Date.parse('2026-12-07T12:00:00.000Z');
const VISITOR: AllowanceRequester = { clientAddress: '203.0.113.7', account: null };
const FREE: AllowanceRequester = { clientAddress: '203.0.113.7', account: { userId: 'user-1', paid: false } };
const PAID: AllowanceRequester = { clientAddress: '203.0.113.7', account: { userId: 'user-1', paid: true } };
const ids = (n: number) => Array.from({ length: n }, (_, i) => `video${String(i).padStart(6, '0')}`);

async function rows() {
	return testDb().db.select().from(publicToolVideoUses).all();
}

describe('pacificDay', () => {
	test.each([
		['2026-12-08T07:59:59.000Z', '2026-12-07'], // 23:59:59 PST
		['2026-12-08T08:00:00.000Z', '2026-12-08'], // midnight PST
		['2026-07-01T06:59:59.000Z', '2026-06-30'], // 23:59:59 PDT
		['2026-07-01T07:00:00.000Z', '2026-07-01'] // midnight PDT
	])('%s is %s in Pacific time', (instant, day) => {
		expect(pacificDay(Date.parse(instant))).toBe(day);
	});
});

describe('claimVideo', () => {
	test('a visitor gets 3 different videos a day; a 4th is refused', async () => {
		const db = testDb().db;
		const [a, b, c, d] = ids(4);
		for (const [i, id] of [a, b, c].entries()) {
			expect(await claimVideo(db, VISITOR, id, T0)).toEqual({ allowed: true, allowance: { used: i + 1, limit: 3, tier: 'visitor' } });
		}
		expect(await claimVideo(db, VISITOR, d, T0)).toEqual({ allowed: false, allowance: { used: 3, limit: 3, tier: 'visitor' } });
	});

	test('a video already counted today stays allowed at the limit and is not counted twice', async () => {
		const db = testDb().db;
		const [a, b, c] = ids(3);
		for (const id of [a, b, c]) await claimVideo(db, VISITOR, id, T0);
		expect(await claimVideo(db, VISITOR, b, T0 + 60_000)).toEqual({ allowed: true, allowance: { used: 3, limit: 3, tier: 'visitor' } });
		expect(await rows()).toHaveLength(3);
	});

	test('a free account gets 3 videos a day, counted apart from its IP address', async () => {
		const db = testDb().db;
		const [a, b, c, d] = ids(4);
		for (const id of [a, b, c]) await claimVideo(db, VISITOR, id, T0);
		for (const [i, id] of [a, b, c].entries()) {
			expect(await claimVideo(db, FREE, id, T0)).toEqual({ allowed: true, allowance: { used: i + 1, limit: 3, tier: 'free' } });
		}
		expect(await claimVideo(db, FREE, d, T0)).toEqual({ allowed: false, allowance: { used: 3, limit: 3, tier: 'free' } });
	});

	test('a paid account gets 25 videos a day, and keeps what it used while free', async () => {
		const db = testDb().db;
		const videos = ids(26);
		for (const id of videos.slice(0, 3)) await claimVideo(db, FREE, id, T0);
		for (const id of videos.slice(3, 25)) expect((await claimVideo(db, PAID, id, T0)).allowed).toBe(true);
		expect(await claimVideo(db, PAID, videos[25], T0)).toEqual({ allowed: false, allowance: { used: 25, limit: 25, tier: 'paid' } });
		expect(await claimVideo(db, VISITOR, videos[25], T0)).toEqual({ allowed: true, allowance: { used: 1, limit: 3, tier: 'visitor' } });
	});

	test('the allowance resets at midnight Pacific and past days are swept', async () => {
		const db = testDb().db;
		const [a, b, c, d] = ids(4);
		for (const id of [a, b, c]) await claimVideo(db, VISITOR, id, T0);
		const nextMidnight = Date.parse('2026-12-08T08:00:00.000Z');
		expect((await claimVideo(db, VISITOR, d, nextMidnight - 1)).allowed).toBe(false);
		expect(await claimVideo(db, VISITOR, d, nextMidnight)).toEqual({ allowed: true, allowance: { used: 1, limit: 3, tier: 'visitor' } });
		expect((await rows()).map((row) => [row.day, row.videoId])).toEqual([['2026-12-08', d]]);
	});

	test('stores keyed hashes, never the address or the account id', async () => {
		const db = testDb().db;
		await claimVideo(db, VISITOR, 'jNQXAC9IVRw', T0);
		await claimVideo(db, FREE, 'jNQXAC9IVRw', T0);
		const stored = await rows();
		expect(stored.map((row) => row.subjectHash).sort()).toEqual([visitorHash('203.0.113.7'), visitorHash('account:user-1')].sort());
		expect(JSON.stringify(stored)).not.toContain('203.0.113.7');
		expect(JSON.stringify(stored)).not.toContain('user-1');
	});
});

describe('readVideoAllowance and releaseVideo', () => {
	test('reading counts today without claiming; releasing frees the slot', async () => {
		const db = testDb().db;
		expect(await readVideoAllowance(db, VISITOR, T0)).toEqual({ used: 0, limit: 3, tier: 'visitor' });
		await claimVideo(db, VISITOR, 'jNQXAC9IVRw', T0);
		expect(await readVideoAllowance(db, VISITOR, T0)).toEqual({ used: 1, limit: 3, tier: 'visitor' });
		expect(await readVideoAllowance(db, FREE, T0)).toEqual({ used: 0, limit: 3, tier: 'free' });
		expect(await readVideoAllowance(db, PAID, T0)).toEqual({ used: 0, limit: 25, tier: 'paid' });
		await releaseVideo(db, VISITOR, 'jNQXAC9IVRw', T0);
		expect(await readVideoAllowance(db, VISITOR, T0)).toEqual({ used: 0, limit: 3, tier: 'visitor' });
	});
});
