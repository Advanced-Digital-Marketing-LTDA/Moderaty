// Behavior of the parked channel pick (encrypted, state-keyed, short-lived,
// bounded cookie), the self-authenticating connect state, and the conditional
// channel upsert.

import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { APP_URL: 'http://localhost:5173', ENCRYPTION_KEY: 'test-encryption-key' } as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { TEST_OWNER as OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { makeCookies } from '$lib/server/testcookies';
import { channelIdArb, idArb, isoTimestampArb } from '$lib/server/testarbitraries';
import { decrypt, encrypt } from '$lib/server/crypto';
import {
	CHANNEL_PICK_COOKIE,
	clearPendingChannelPick,
	createChannelState,
	decodeChannelState,
	parkPendingChannelPick,
	readPendingChannelPick,
	upsertChannelConnection
} from '$lib/server/channelConnect';
import { channels } from '$lib/server/db/schema';

setupTestDb(['channels']);

const TTL_MS = 10 * 60 * 1000;
const START = Date.UTC(2030, 0, 1);
type Jar = ReturnType<typeof makeCookies>;

beforeEach(() => {
	// Only Date is faked: the database client needs real timers.
	vi.useFakeTimers({ toFake: ['Date'], now: START });
	return () => vi.useRealTimers();
});

const pickArb = fc.record({ refreshToken: idArb, channels: fc.array(fc.record({ id: channelIdArb, title: fc.string({ maxLength: 20 }) }), { minLength: 1, maxLength: 4 }) });
const read = (jar: Jar, state: string, user: string) => readPendingChannelPick(jar as never, state, user);

/** A jar whose pick cookie holds an arbitrary, validly encrypted payload. */
function forgedJar(payload: unknown): Jar {
	const jar = makeCookies();
	jar.set(CHANNEL_PICK_COOKIE, encrypt(JSON.stringify(payload)), { path: '/' });
	return jar;
}

test('each parked pick is readable only by its own flow and user, for ten minutes, and only the five newest are kept', () => {
	const states = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
	const users = ['user-1', 'user-2'];
	const stepArb = fc.record({
		kind: fc.constantFrom('park', 'park', 'park', 'clear'),
		state: fc.constantFrom(...states),
		user: fc.constantFrom(...users),
		pick: pickArb,
		wait: fc.oneof({ weight: 12, arbitrary: fc.constant(0) }, fc.constantFrom(TTL_MS, TTL_MS + 1), fc.integer({ min: 0, max: TTL_MS }))
	});
	fc.assert(
		fc.property(fc.array(stepArb, { maxLength: 14, size: 'max' }), (steps) => {
			vi.setSystemTime(START);
			const jar = makeCookies();
			let model: Array<{ state: string; user: string; ts: number; pick: unknown }> = [];
			for (const { kind, state, user, pick, wait } of steps) {
				vi.setSystemTime(Date.now() + wait);
				model = model.filter((entry) => entry.state !== state);
				if (kind === 'park') {
					model = [...model.filter((entry) => Date.now() - entry.ts <= TTL_MS), { state, user, ts: Date.now(), pick }].slice(-5);
					parkPendingChannelPick(jar as never, state, pick, user);
				} else clearPendingChannelPick(jar as never, state);

				for (const each of states) {
					for (const reader of users) {
						const entry = model.find((parked) => parked.state === each && parked.user === reader && Date.now() - parked.ts <= TTL_MS);
						expect(read(jar, each, reader)).toEqual(entry?.pick ?? null);
					}
				}
				const raw = jar.get(CHANNEL_PICK_COOKIE);
				if (model.length === 0) expect(raw).toBeUndefined();
				else expect(JSON.parse(decrypt(raw!)).map((entry: { state: string }) => entry.state)).toEqual(model.map((entry) => entry.state));
			}
		})
	);
});

test('the pick cookie keeps the grant secret and out of reach of scripts and other sites, and is removed with its last pick', () => {
	fc.assert(
		fc.property(pickArb, fc.constantFrom('http://localhost:5173', 'https://moderaty.test'), (pick, appUrl) => {
			mocks.env.APP_URL = appUrl;
			const jar = makeCookies();
			parkPendingChannelPick(jar as never, 's', pick, 'user-1');
			expect(jar.setCalls).toEqual([
				{ name: CHANNEL_PICK_COOKIE, value: expect.any(String), opts: { path: '/', httpOnly: true, sameSite: 'lax', secure: appUrl.startsWith('https'), maxAge: TTL_MS / 1000 } }
			]);
			expect(jar.setCalls[0].value).not.toContain(pick.refreshToken);
			clearPendingChannelPick(jar as never, 's');
			expect(jar.setCalls).toHaveLength(1);
			// A cookie set at / is only removed when it is deleted at /.
			expect(jar.deleteCalls).toEqual([{ name: CHANNEL_PICK_COOKIE, opts: { path: '/' } }]);
		})
	);
});

test('a malformed pick is never handed to the picker', () => {
	const good = { state: 's', ts: START, userId: 'user-1', refreshToken: 'grant', channels: [{ id: 'UC1', title: 'One' }] };
	const badChannelArb = fc.constantFrom<unknown>(null, 'text', 7, {}, { id: 42, title: 'One' }, { id: '', title: 'One' }, { id: 'UC1' }, { id: 'UC1', title: 42 });
	const badEntryArb = fc.oneof(
		fc.constantFrom<unknown>(null, 'text', 7, { ...good, state: 7 }),
		fc.constantFrom<unknown>('soon', null, undefined).map((ts) => ({ ...good, ts })),
		fc.constantFrom<unknown>(42, '', null, undefined).map((refreshToken) => ({ ...good, refreshToken })),
		fc.constantFrom<unknown>(null, undefined, '').map((userId) => ({ ...good, userId })),
		fc.constantFrom<unknown>({}, [], null, 'UC1', { length: 1 }).map((parked) => ({ ...good, channels: parked })),
		fc.tuple(fc.nat({ max: 2 }), badChannelArb).map(([position, bad]) => ({ ...good, channels: [good.channels[0], good.channels[0]].toSpliced(position, 0, bad as never) }))
	);
	expect(read(forgedJar([good]), 's', 'user-1')).not.toBeNull();
	fc.assert(
		fc.property(fc.oneof(badEntryArb.map((entry) => [entry]), fc.constantFrom<unknown>(good, 'text', null, 7)), (payload) => {
			expect(read(forgedJar(payload), 's', 'user-1')).toBeNull();
		})
	);
});

test('an unreadable pick cookie reads as no pick and is removed on clear', () => {
	fc.assert(
		fc.property(fc.option(fc.oneof(fc.string(), fc.constant(encrypt('not-json')), fc.constant(encrypt('"text"')))), (raw) => {
			const jar = makeCookies();
			if (raw !== null) jar.set(CHANNEL_PICK_COOKIE, raw, { path: '/' });
			expect(read(jar, 's', 'user-1')).toBeNull();
			clearPendingChannelPick(jar as never, 's');
			expect(jar.get(CHANNEL_PICK_COOKIE)).toBeUndefined();
			expect(jar.deleteCalls).toHaveLength(1);
		})
	);
});

test('a connect state names its starter for ten minutes and hides who that is', () => {
	fc.assert(
		fc.property(fc.uuid(), fc.oneof(fc.constantFrom(-1, 0, TTL_MS, TTL_MS + 1), fc.integer({ min: -TTL_MS, max: 3 * TTL_MS })), (userId, age) => {
			vi.setSystemTime(START);
			const state = createChannelState(userId);
			expect(state).not.toContain(userId);
			vi.setSystemTime(START + age);
			// A state from the future is refused: a skewed clock must not extend it.
			expect(decodeChannelState(state)).toEqual(age >= 0 && age <= TTL_MS ? { userId } : null);
		})
	);
});

test('a forged or malformed connect state decodes to nobody', () => {
	const payloadArb = fc.oneof(
		fc.constantFrom<unknown>(null, 7, 'text', [], {}),
		fc.constantFrom<unknown>('', 7, null, undefined).map((userId) => ({ userId, ts: START })),
		fc.constantFrom<unknown>('soon', null, undefined, [START]).map((ts) => ({ userId: 'user-1', ts }))
	);
	fc.assert(
		fc.property(fc.oneof(fc.string(), fc.constant(encrypt('not-json')), payloadArb.map((payload) => encrypt(JSON.stringify(payload)))), (state) => {
			expect(decodeChannelState(state)).toBeNull();
		})
	);
});

test('connecting claims a new, orphan or own-team channel, and never touches another team\'s', async () => {
	const existingArb = fc.record({ orgId: fc.constantFrom(null, OWNER.orgId, 'org-2'), active: fc.constantFrom(0, 1), title: fc.string({ maxLength: 20 }), cursor: fc.option(isoTimestampArb, { nil: null }), createdAt: isoTimestampArb });
	await fc.assert(
		fc.asyncProperty(fc.option(existingArb), fc.string({ maxLength: 20 }), idArb, async (existing, title, refreshToken) => {
			await wipeTables(['channels']);
			vi.setSystemTime(START);
			const rowOf = () => testDb().db.select().from(channels).where(eq(channels.id, 'UC1')).get();
			if (existing) await testDb().db.insert(channels).values({ ...existing, id: 'UC1', userId: existing.orgId && 'user-9', refreshTokenEnc: 'old-enc' });
			const before = await rowOf();

			const result = await upsertChannelConnection(OWNER, { id: 'UC1', title }, refreshToken);

			const after = (await rowOf())!;
			if (existing?.orgId === 'org-2') {
				expect(result).toBe('conflict');
				expect(after).toEqual(before);
			} else {
				expect(result).toBe('ok');
				expect(decrypt(after.refreshTokenEnc)).toBe(refreshToken);
				expect(after.refreshTokenEnc).not.toBe(refreshToken);
				const claimed = { userId: OWNER.id, orgId: OWNER.orgId, title, active: 1, refreshTokenEnc: after.refreshTokenEnc };
				// A reconnect keeps its place in the scan; a new channel starts at the connection, never in the past.
				const connectedAt = new Date(START).toISOString();
				expect(after).toMatchObject(before ? { ...before, ...claimed } : { ...claimed, cursor: connectedAt, createdAt: connectedAt });
			}
		})
	);
});
