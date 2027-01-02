import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

vi.mock('$env/dynamic/private', () => ({ env: { OPENAI_API_KEY: 'deployment-key' } }));

import { scoreComment, serializeScores, type ToxicityScores } from './moderation';

const CATEGORIES = ['harassment', 'harassment/threatening', 'hate', 'hate/threatening', 'illicit', 'illicit/violent', 'self-harm', 'self-harm/intent', 'self-harm/instructions', 'sexual', 'sexual/minors', 'violence', 'violence/graphic'] as const;

const score = fc.oneof(fc.constantFrom(0, 1), fc.double({ min: 0, max: 1, noNaN: true }));
const scoresArb = fc.tuple(...CATEGORIES.map(() => score)).map((values) => Object.fromEntries(CATEGORIES.map((category, i) => [category, values[i] + 0])) as ToxicityScores);
const keyArb = fc.stringMatching(/^sk-[A-Za-z0-9]{8,20}$/);

afterEach(() => vi.unstubAllGlobals());

function stubReply(body: string, status = 200) {
	const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status }));
	vi.stubGlobal('fetch', fetch);
	return fetch;
}
const reply = (scores: unknown) => JSON.stringify({ results: [{ category_scores: scores }] });

test('the result is every category score and their maximum, for the text sent with the given key', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string(), keyArb, scoresArb, async (text, key, scores) => {
			const fetch = stubReply(reply(scores));
			const result = await scoreComment(text, undefined, key);
			// JSON has no -0, so compare against what the provider could actually send.
			const sent = JSON.parse(JSON.stringify(scores)) as ToxicityScores;
			expect(result.scores).toEqual(sent);
			expect(result.score).toBe(Math.max(...Object.values(sent)));
			expect(JSON.parse(serializeScores(result.scores))).toEqual(sent);
			expect(fetch).toHaveBeenCalledTimes(1);
			const [url, init] = fetch.mock.calls[0];
			expect(new URL(url).href).toBe('https://api.openai.com/v1/moderations');
			expect(init.method).toBe('POST');
			expect(init.headers).toEqual({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' });
			expect(JSON.parse(String(init.body))).toEqual({ model: 'omni-moderation-latest', input: text });
		})
	);
});

test('a score set with any one category missing or outside 0 to 1 is rejected whole', async () => {
	const bad = fc.oneof(
		fc.constantFrom(undefined, null, '0.5', true, [], {}),
		fc.double({ min: 1, minExcluded: true, max: 1e6, noNaN: true }),
		fc.double({ min: -1e6, max: -1e-9, noNaN: true })
	);
	await fc.assert(
		fc.asyncProperty(scoresArb, fc.constantFrom(...CATEGORIES), bad, async (scores, category, value) => {
			stubReply(reply({ ...scores, [category]: value }));
			await expect(scoreComment('text', undefined, 'sk-key')).rejects.toThrow('out-of-range category scores');
		})
	);
	// JSON overflow parses as Infinity.
	stubReply(reply(Object.fromEntries(CATEGORIES.map((category) => [category, 0]))).replace('"hate":0', '"hate":1e999'));
	await expect(scoreComment('text', undefined, 'sk-key')).rejects.toThrow('out-of-range category scores');
});

test('a failed request or a body without category scores is an error, never a zero score', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('null', '5', '"x"', '{}', '[]', '{"results":[]}', '{"results":[{}]}', '<html>'), async (body) => {
			stubReply(body);
			await expect(scoreComment('text', undefined, 'sk-key')).rejects.toThrow(/moderation/);
		})
	);
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(400, 401, 403, 404, 422), scoresArb, async (status, scores) => {
			stubReply(reply(scores), status);
			await expect(scoreComment('text', undefined, 'sk-key')).rejects.toThrow(`moderation failed: ${status}`);
		}),
		{ numRuns: 100 }
	);
});

test('without a key from the caller nothing is sent, whatever the deployment has', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string(), fc.constantFrom(undefined, ''), async (text, key) => {
			const fetch = stubReply(reply({}));
			await expect(scoreComment(text, undefined, key)).rejects.toThrow('OPENAI_API_KEY is required');
			expect(fetch).not.toHaveBeenCalled();
		})
	);
});

test('an expired deadline stops the request before it is sent', async () => {
	const fetch = stubReply(reply({}));
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 100_000 }), async (late) => {
			await expect(scoreComment('text', Date.now() - late, 'sk-key')).rejects.toThrow('deadline');
		})
	);
	expect(fetch).not.toHaveBeenCalled();
});
