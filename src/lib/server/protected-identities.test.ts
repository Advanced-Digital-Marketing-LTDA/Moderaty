import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channelAllowedHandles } from '$lib/server/db/schema';
import { MAX_HANDLES_PER_CHANNEL, loadProtectedIdentities } from './allowlist';
import { DeadlineExceededError } from './http';
import { HandleNotFoundError } from './youtube';

setupTestDb(['channel_allowed_handles']);
beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));

type Answer = 'ann' | 'bob' | 'cat' | 'released' | 'outage' | 'padded' | 'empty';
const answerArb = fc.constantFrom<Answer>('ann', 'bob', 'cat', 'released', 'outage', 'padded', 'empty');
const provider = (answers: Map<string, Answer>) =>
	vi.fn(async (handle: string) => {
		const answer = answers.get(handle)!;
		if (answer === 'released') throw new HandleNotFoundError();
		if (answer === 'outage') throw new Error('lookup unavailable');
		if (answer === 'padded') return ' ann ';
		if (answer === 'empty') return '';
		return `id-${answer}`;
	});
const failed = (answer: Answer) => answer === 'outage' || answer === 'padded' || answer === 'empty';

async function arrange(mine: string[], others: string[] = []) {
	await wipeTables(['channel_allowed_handles']);
	const rows = [...mine.map((handle) => ({ channelId: 'mine', handle })), ...others.map((handle) => ({ channelId: 'other', handle }))];
	for (const row of rows) await testDb().db.insert(channelAllowedHandles).values({ ...row, createdAt: '2026-01-01T00:00:00.000Z' });
}
const handlesArb = fc.uniqueArray(fc.tuple(fc.stringMatching(/^[a-z]{3,8}$/), answerArb), { selector: ([handle]) => handle, maxLength: 12 });

test('each configured handle protects whoever holds it now, the newest handle naming a shared holder, and no identity is stored', async () => {
	await fc.assert(
		fc.asyncProperty(handlesArb, fc.uniqueArray(fc.stringMatching(/^[a-z]{9}$/), { maxLength: 3 }), async (entries, others) => {
			vi.mocked(console.error).mockClear();
			await arrange(entries.map(([handle]) => handle), others);
			const resolve = provider(new Map(entries));
			const result = await loadProtectedIdentities('mine', undefined, resolve);

			const expected = new Map<string, string>();
			for (const [handle, answer] of [...entries].reverse()) if (!failed(answer) && answer !== 'released' && !expected.has(`id-${answer}`)) expected.set(`id-${answer}`, handle);
			expect(result.byChannelId).toEqual(expected);
			expect(result.configured).toBe(entries.length > 0);
			expect(result.unresolved).toBe(entries.some(([, answer]) => failed(answer)));
			const failures = entries.filter(([, answer]) => failed(answer)).length;
			expect(vi.mocked(console.error).mock.calls.map(([, ...details]) => details)).toEqual(failures ? [[{ channelId: 'mine', failures }, expect.any(Error)]] : []);
			expectInformativeLogs(console.error);
			expect(resolve.mock.calls.map(([handle]) => handle).sort()).toEqual(entries.map(([handle]) => handle).sort());
			const stored = await testDb().db.select().from(channelAllowedHandles).all();
			expect(JSON.stringify(stored)).not.toMatch(/id-(ann|bob|cat)/);
		}),
		{ numRuns: 100 }
	);
});

test('a later snapshot asks again only about failed, new or re-added handles', async () => {
	await fc.assert(
		fc.asyncProperty(handlesArb, fc.stringMatching(/^[a-z]{9}$/), answerArb, async (entries, added, later) => {
			await arrange(entries.map(([handle]) => handle));
			const first = await loadProtectedIdentities('mine', undefined, provider(new Map(entries)));
			await testDb().db.insert(channelAllowedHandles).values({ channelId: 'mine', handle: added, createdAt: '2026-01-02T00:00:00.000Z' });
			const resolve = provider(new Map([...entries.map(([handle]) => [handle, later] as [string, Answer]), [added, later]]));
			await loadProtectedIdentities('mine', undefined, resolve, first);
			const asked = [...entries.filter(([, answer]) => failed(answer)).map(([handle]) => handle), added];
			expect(resolve.mock.calls.map(([handle]) => handle).sort()).toEqual(asked.sort());
		}),
		{ numRuns: 100 }
	);
});

test('without a way to look handles up every configured channel is unresolved, and a deadline aborts', async () => {
	await fc.assert(
		fc.asyncProperty(handlesArb.filter((entries) => entries.length > 0), async (entries) => {
			await arrange(entries.map(([handle]) => handle));
			await expect(loadProtectedIdentities('mine')).resolves.toMatchObject({ unresolved: true, configured: true, byChannelId: new Map() });
			const expired = new DeadlineExceededError();
			await expect(loadProtectedIdentities('mine', undefined, async () => { throw expired; })).rejects.toBe(expired);
		}),
		{ numRuns: 100 }
	);
});

test('a configuration over the supported size fails instead of protecting part of it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (extra) => {
			await arrange(Array.from({ length: MAX_HANDLES_PER_CHANNEL + extra }, (_, i) => `handle-${i}`));
			await expect(loadProtectedIdentities('mine', undefined, async () => 'id-ann')).rejects.toThrow('limit');
		}),
		{ numRuns: 100 }
	);
});
