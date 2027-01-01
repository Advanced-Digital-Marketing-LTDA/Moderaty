import fc from 'fast-check';
import { expect, test } from 'vitest';
import './testarbitraries';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channelAllowedHandles, channels } from '$lib/server/db/schema';
import { MAX_HANDLES_PER_CHANNEL, addHandle, listHandles, loadHandleSet, normalizeHandle, removeHandle, validateHandle } from './allowlist';

const TABLES = ['channel_allowed_handles', 'channels'];
setupTestDb(TABLES);

const rows = () => testDb().db.select().from(channelAllowedHandles).all();
const handleArb = fc.stringMatching(/^[a-z0-9._-]{3,30}$/);
/** How an owner might type a stored handle: padding, one @, any letter case. */
const typedArb = fc.record({ handle: handleArb, at: fc.boolean(), pad: fc.constantFrom('', ' ', '  ', '\t'), casing: fc.array(fc.boolean(), { minLength: 30, maxLength: 30 }) }).map(({ handle, at, pad, casing }) => ({
	handle,
	typed: `${pad}${at ? '@' : ''}${[...handle].map((c, i) => (casing[i] ? c.toUpperCase() : c)).join('')}${pad}`
}));

/** The channel identity the provider answers with; it must never be stored. */
const AUTHOR = 'verified-author';

test('however a handle is typed it is stored in one form, and only YouTube’s handle alphabet and length pass', () => {
	fc.assert(
		fc.property(typedArb, fc.constantFrom(' ', '!', 'ü', '@', '/', ':'), fc.nat(), fc.nat(40), ({ handle, typed }, bad, at, length) => {
			expect(validateHandle(typed)).toBe(handle);
			expect(normalizeHandle(normalizeHandle(typed))).toBe(normalizeHandle(typed));
			// A forbidden character anywhere inside, or a second @, is refused.
			const position = 1 + (at % (handle.length - 1));
			const spoiled = `${handle.slice(0, position)}${bad}${handle.slice(position)}`.slice(0, 30);
			expect(() => validateHandle(spoiled)).toThrow('handle');
			expect(() => validateHandle(`@@${handle.slice(0, 28)}`)).toThrow('handle');
			const sized = 'a'.repeat(length);
			if (length >= 3 && length <= 30) expect(validateHandle(sized)).toBe(sized);
			else expect(() => validateHandle(sized)).toThrow('handle');
		}),
		{ numRuns: 200 }
	);
});

const channelArb = fc.constantFrom('UC1', 'UC2');
const stepArb = fc.record({ channel: channelArb, pick: fc.nat(3), remove: fc.boolean(), at: fc.boolean() });

test('each channel keeps its own handles, once each and newest first, through any adds and removals', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(handleArb, { minLength: 4, maxLength: 4 }), fc.array(stepArb, { maxLength: 12 }), async (names, steps) => {
			await wipeTables(TABLES);
			const model: Record<string, string[]> = { UC1: [], UC2: [] };
			for (const { channel, pick, remove, at } of steps) {
				const name = names[pick];
				const stored = (await rows()).find((row) => row.channelId === channel && row.handle === name);
				const other = channel === 'UC1' ? 'UC2' : 'UC1';
				if (remove) {
					if (!stored) continue;
					// Only the owning channel can remove a row.
					await expect(removeHandle(other, stored.id)).resolves.toBeNull();
					await expect(removeHandle(channel, stored.id)).resolves.toMatchObject({ id: stored.id, handle: name });
					model[channel] = model[channel].filter((h) => h !== name);
				} else {
					const row = await addHandle(channel, at ? `@${name.toUpperCase()}` : name);
					expect(row).toMatchObject({ channelId: channel, handle: name, ...(stored ? { id: stored.id } : {}) });
					if (!stored) model[channel].unshift(name);
				}
			}
			for (const channel of ['UC1', 'UC2']) {
				expect((await listHandles(channel)).map((row) => row.handle)).toEqual(model[channel]);
				expect(await loadHandleSet(channel)).toEqual(new Set(model[channel]));
			}
		}),
		{ numRuns: 100 }
	);
});

test('an unusable handle or row id changes nothing', async () => {
	await fc.assert(
		fc.asyncProperty(handleArb, fc.constantFrom('', '@', 'ab', 'so me', 'a'.repeat(31)), fc.constantFrom(0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY), async (name, bad, id) => {
			await wipeTables(TABLES);
			const row = await addHandle('UC1', name);
			await expect(addHandle('UC1', bad)).rejects.toThrow('handle');
			await expect(removeHandle('UC1', id)).rejects.toThrow('Invalid handle ID');
			expect(await rows()).toEqual([row]);
		}),
		{ numRuns: 100 }
	);
});

const fill = (count: number) => testDb().db.insert(channelAllowedHandles).values(Array.from({ length: count }, (_, i) => ({ channelId: 'UC1', handle: `handle-${i}`, createdAt: '2026-01-01T00:00:00.000Z' })));

test('the cap holds against adds that wait for verification at the same time, and stored handles stay addable', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 4 }), fc.nat(), async (room, adds, pick) => {
			await wipeTables(TABLES);
			await fill(MAX_HANDLES_PER_CHANNEL - room);
			let release!: () => void;
			const gate = new Promise<void>((resolve) => (release = resolve));
			const pending = Array.from({ length: adds }, (_, i) => addHandle('UC1', `new-${i}`, async () => {
				await gate;
				return AUTHOR;
			}));
			release();
			const results = await Promise.allSettled(pending);
			// The in-memory database may also refuse an overlapping write outright.
			const added = results.filter((r) => r.status === 'fulfilled').length;
			expect(added).toBeGreaterThanOrEqual(Math.min(room, 1));
			expect(added).toBeLessThanOrEqual(room);
			expect(await rows()).toHaveLength(MAX_HANDLES_PER_CHANNEL - room + added);
			for (let i = added; i < room; i++) await addHandle('UC1', `later-${i}`);
			await expect(addHandle('UC1', 'one-more')).rejects.toThrow(`${MAX_HANDLES_PER_CHANNEL}`);
			const stored = await rows();
			expect(stored).toHaveLength(MAX_HANDLES_PER_CHANNEL);
			const existing = stored[pick % stored.length];
			await expect(addHandle('UC1', existing.handle, async () => 'verified-author')).resolves.toEqual(existing);
			expect(await rows()).toEqual(stored);
			// No channel identity is ever written.
			expect(JSON.stringify(stored)).not.toContain('verified-author');
		}),
		{ numRuns: 100 }
	);
});

test('what happens while the provider is asked decides whether the handle is stored', async () => {
	await fc.assert(
		fc.asyncProperty(handleArb, fc.boolean(), fc.constantFrom('fails', 'removed', 'added', 'reconnected', 'unchanged'), async (name, stored, meanwhile) => {
			// Only a handle that is there can be removed meanwhile.
			const existed = stored || meanwhile === 'removed';
			await wipeTables(TABLES);
			await testDb().db.insert(channels).values({ id: 'UC1', title: 'Channel', refreshTokenEnc: 'grant', orgId: null });
			if (existed) await addHandle('UC1', name);
			const before = await rows();
			let during = before;
			const run = addHandle('UC1', name, async () => {
				if (meanwhile === 'fails') throw new Error('lookup unavailable');
				if (meanwhile === 'removed') await removeHandle('UC1', before[0].id);
				if (meanwhile === 'added') await addHandle('UC1', name);
				if (meanwhile === 'reconnected') await testDb().db.update(channels).set({ refreshTokenEnc: 'new-grant' });
				during = await rows();
				return AUTHOR;
			}, { orgId: null, refreshTokenEnc: 'grant' });
			if (meanwhile === 'fails') {
				await expect(run).rejects.toThrow('lookup unavailable');
				expect(await rows()).toEqual(before);
			} else if (meanwhile === 'removed' || meanwhile === 'reconnected') {
				await expect(run).rejects.toMatchObject({ status: meanwhile === 'reconnected' ? 409 : 400, message: expect.stringMatching(/\w/) });
				expect(await rows()).toEqual(during);
			} else {
				await expect(run).resolves.toMatchObject({ handle: name });
				expect(await rows()).toHaveLength(1);
				if (existed || meanwhile === 'added') expect(await rows()).toEqual(during);
			}
		}),
		{ numRuns: 100 }
	);
});
