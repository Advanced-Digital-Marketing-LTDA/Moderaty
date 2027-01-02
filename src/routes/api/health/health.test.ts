import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setupTestDb, testDb } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
import { GET } from './+server';

setupTestDb([]);
beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

test('the probe answers ok exactly while the database does, and the reason for an outage stays on the server', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.option(fc.stringMatching(/^hrana [a-z0-9]{8}$/), { freq: 2 }), { minLength: 1, maxLength: 4 }), async (outages) => {
			for (const outage of outages) {
				vi.mocked(console.error).mockClear();
				const query = vi.spyOn(testDb().client, 'execute');
				if (outage !== null) query.mockRejectedValue(new Error(outage));
				const reply = await Promise.resolve(GET({} as never)).then((response) => response, (thrown) => thrown);
				query.mockRestore();

				expect(reply.status).toBe(outage === null ? 200 : 503);
				if (outage === null) {
					expect(await reply.json()).toEqual({ status: 'ok' });
					expect(console.error).not.toHaveBeenCalled();
					continue;
				}
				expect(JSON.stringify(reply)).not.toContain(outage);
				expect(reply.body.message).toMatch(/\w/);
				expect(vi.mocked(console.error).mock.calls).toEqual([[expect.stringMatching(/\w/), expect.objectContaining({ cause: expect.objectContaining({ message: outage }) })]]);
			}
		}),
		{ numRuns: 100 }
	);
});
