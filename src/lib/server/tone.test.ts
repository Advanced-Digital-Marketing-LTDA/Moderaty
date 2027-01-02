import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

const env = vi.hoisted(() => ({ OPENAI_API_KEY: 'deployment-key' }) as Record<string, string | undefined>);
vi.mock('$env/dynamic/private', () => ({ env }));

import { LGBTQIA_PROTECTION_SECTION, TONE_PROMPT, WOMEN_PROTECTION_SECTION } from '$lib/server/tonePrompt.js';
import { samplingParams } from './openaiChat';
import { scoreTone } from './tone';

afterEach(() => {
	vi.unstubAllGlobals();
	delete env.OPENAI_TONE_MODEL;
});

function stubReply(body: string, status = 200) {
	const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(body, { status }));
	vi.stubGlobal('fetch', fetch);
	return fetch;
}
const reply = (content: unknown) => JSON.stringify({ choices: [{ message: { content } }] });

type Body = { model: string; response_format: unknown; messages: { role: string; content: string }[] } & Record<string, unknown>;
const sentBody = (fetch: ReturnType<typeof stubReply>, call = 0) => JSON.parse(String(fetch.mock.calls[call][1].body)) as Body;

const textArb = fc.string({ minLength: 1 });
const contextArb = fc.record({ videoTitle: textArb, videoDescription: textArb });
const flag = fc.constantFrom(1, 0, null, undefined);
const score = fc.oneof(fc.constantFrom(0, 1), fc.double({ min: 0, max: 1, noNaN: true })).map((value) => value + 0);

test('comment and video text reach the model only inside a fresh data marker, with the rubric the channel asked for', async () => {
	await fc.assert(
		fc.asyncProperty(textArb, contextArb, flag, flag, score, fc.constantFrom(undefined, 'gpt-6-luna', 'gpt-4.1-nano'), async (text, context, lgbtqia, women, value, model) => {
			env.OPENAI_TONE_MODEL = model;
			const fetch = stubReply(reply(JSON.stringify({ score: value })));
			const protections = { protectLgbtqia: lgbtqia, protectWomen: women };
			expect(await scoreTone(text, context, undefined, protections, 'sk-org')).toEqual({ score: value });
			await scoreTone(text, context, undefined, protections, 'sk-org');

			const [url, init] = fetch.mock.calls[0];
			expect(new URL(url).href).toBe('https://api.openai.com/v1/chat/completions');
			expect(init.method).toBe('POST');
			expect(init.headers).toEqual({ Authorization: 'Bearer sk-org', 'Content-Type': 'application/json' });

			const tags = [0, 1].map((call) => {
				const body = sentBody(fetch, call);
				const used = model ?? 'gpt-6-luna';
				expect(body).toMatchObject({ model: used, response_format: { type: 'json_object' }, ...samplingParams(used) });
				const [system, user] = body.messages;
				expect([system.role, user.role, body.messages.length]).toEqual(['system', 'user', 2]);
				const tag = /<(data-[0-9a-f]{16})>/.exec(system.content)![1];
				expect(system.content).toContain(`</${tag}>`);
				expect(user.content.startsWith(`<${tag}>\n`)).toBe(true);
				expect(user.content.endsWith(`\n</${tag}>`)).toBe(true);
				for (const untrusted of [text, context.videoTitle, context.videoDescription]) expect(user.content).toContain(untrusted);
				expect(system.content.startsWith(TONE_PROMPT)).toBe(true);
				expect(system.content.includes(LGBTQIA_PROTECTION_SECTION)).toBe(lgbtqia === 1);
				expect(system.content.includes(WOMEN_PROTECTION_SECTION)).toBe(women === 1);
				return tag;
			});
			expect(tags[0]).not.toBe(tags[1]);
		}),
		{ numRuns: 100 }
	);
});

test('only one number from 0 to 1 is accepted as a score', async () => {
	const badContent = fc.oneof(
		fc.string().filter((s) => !/"score"/.test(s)),
		fc.constantFrom(undefined, null, 5, {}, '{}', 'null', '{"score":"0.5"}', '{"score":null}', '{"score":true}', '{"score":1e999}', '{"verdict":0.5}'),
		fc.double({ min: 1, minExcluded: true, max: 1e6, noNaN: true }).map((value) => JSON.stringify({ score: value })),
		fc.double({ min: -1e6, max: -1e-9, noNaN: true }).map((value) => JSON.stringify({ score: value }))
	);
	await fc.assert(
		fc.asyncProperty(badContent, async (content) => {
			stubReply(reply(content));
			await expect(scoreTone('text', { videoTitle: 't', videoDescription: 'd' }, undefined, {}, 'sk-org')).rejects.toThrow('missing or out-of-range score');
		})
	);
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('{}', '{"choices":[]}', '{"choices":[null]}', '{"choices":[{}]}', '{"choices":[{"message":{}}]}'), async (body) => {
			stubReply(body);
			await expect(scoreTone('text', { videoTitle: 't', videoDescription: 'd' }, undefined, {}, 'sk-org')).rejects.toThrow('missing or out-of-range score');
		})
	);
});

test('a failed request is an error, and without a key from the caller nothing is sent', async () => {
	const context = { videoTitle: 't', videoDescription: 'd' };
	const failureArb = fc.oneof(
		fc.tuple(fc.constantFrom(400, 401, 403, 404), fc.string()).map(([status, body]) => ({ status, body, key: 'sk-org', ago: 0, message: `tone failed: ${status}`, sent: true })),
		fc.constantFrom('<html>', '', 'not json', '{', 'undefined').map((body) => ({ status: 200, body, key: 'sk-org', ago: 0, message: 'tone returned invalid JSON', sent: true })),
		fc.constantFrom(undefined, '').map((key) => ({ status: 200, body: reply('{"score":0}'), key, ago: 0, message: 'OPENAI_API_KEY is required', sent: false })),
		fc.integer({ min: 1, max: 1_000_000_000 }).map((ago) => ({ status: 200, body: reply('{"score":0}'), key: 'sk-org', ago, message: 'deadline', sent: false }))
	);
	await fc.assert(
		fc.asyncProperty(failureArb, async ({ status, body, key, ago, message, sent }) => {
			const fetch = stubReply(body, status);
			await expect(scoreTone('text', context, ago ? Date.now() - ago : undefined, {}, key)).rejects.toThrow(message);
			if (key === undefined) await expect(scoreTone('text', context)).rejects.toThrow('OPENAI_API_KEY is required');
			expect(fetch.mock.calls.length > 0).toBe(sent);
		})
	);
});
