import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

const env = vi.hoisted(() => ({ OPENAI_API_KEY: 'deployment-key' }) as Record<string, string | undefined>);
vi.mock('$env/dynamic/private', () => ({ env }));

import { CLAIM_MAX_LENGTH, classifyFeedback } from './feedback';
import { FEEDBACK_CATEGORIES, FEEDBACK_PROMPT } from './feedbackPrompt.js';
import { DeadlineExceededError } from './http';
import { chatReply, expectChatRequest, readChat, stubChat } from './testopenai';
import './testarbitraries';

const CONTEXT = { videoTitle: 'title', videoDescription: 'description' };
const INVALID = 'feedback response has missing or invalid classification';

afterEach(() => {
	vi.unstubAllGlobals();
	delete env.OPENAI_FEEDBACK_MODEL;
});

const claimArb = fc.oneof(fc.string({ minLength: 1, maxLength: 40 }), fc.integer({ min: CLAIM_MAX_LENGTH - 2, max: CLAIM_MAX_LENGTH }).map((length) => 'x'.repeat(length))).filter((claim) => claim.trim() !== '');
const verdictArb = fc.record({ category: fc.constantFrom(...FEEDBACK_CATEGORIES), hasAbuse: fc.boolean(), claim: claimArb });

test('a verdict keeps its category, abuse flag and trimmed claim, and one without feedback carries no claim', async () => {
	await fc.assert(
		fc.asyncProperty(verdictArb, async (verdict) => {
			stubChat(() => chatReply(JSON.stringify(verdict)));
			expect(await classifyFeedback('text', CONTEXT, undefined, 'sk-org')).toEqual({ ...verdict, claim: verdict.category === 'none' ? '' : verdict.claim.trim() });
		})
	);
});

test('comment and video text reach the model only inside a fresh data marker, on the key the caller resolved', async () => {
	const textArb = fc.string({ minLength: 1 });
	await fc.assert(
		fc.asyncProperty(textArb, fc.record({ videoTitle: textArb, videoDescription: textArb }), fc.constantFrom(undefined, 'gpt-6-luna', 'gpt-4.1-nano'), async (text, context, model) => {
			env.OPENAI_FEEDBACK_MODEL = model;
			const fetch = stubChat(() => chatReply('{"category":"none","hasAbuse":false,"claim":""}'));
			await classifyFeedback(text, context, undefined, 'sk-org');
			await classifyFeedback(text, context, undefined, 'sk-org');
			const [first, second] = fetch.mock.calls.map((call) => {
				expectChatRequest(call, 'sk-org', model ?? 'gpt-6-luna');
				return readChat(call[1]);
			});
			for (const untrusted of [text, context.videoTitle, context.videoDescription]) expect(first.payload).toContain(untrusted);
			expect(first.system.startsWith(FEEDBACK_PROMPT)).toBe(true);
			expect(first.tag).not.toBe(second.tag);
		}),
		{ numRuns: 100 }
	);
});

test('a reasoning model is asked for little effort and never given a temperature, and any other model answers at temperature 0', async () => {
	const reasoningArb = fc.tuple(fc.oneof(fc.nat({ max: 9 }).map((n) => `o${n}`), fc.constantFrom('gpt-5', 'gpt-6')), fc.constantFrom('', '-mini', '-luna', '.1')).map((parts) => parts.join(''));
	const otherArb = fc.oneof(fc.constantFrom('gpt-4', 'gpt-4.1-nano', 'gpt-4o', 'gpt-3.5-turbo'), reasoningArb.map((name) => `ft:${name}`));
	await fc.assert(
		fc.asyncProperty(fc.oneof(reasoningArb.map((model) => ({ model, settings: { reasoning_effort: 'low' } })), otherArb.map((model) => ({ model, settings: { temperature: 0 } }))), async ({ model, settings }) => {
			env.OPENAI_FEEDBACK_MODEL = model;
			const fetch = stubChat(() => chatReply('{"category":"none","hasAbuse":false,"claim":""}'));
			await classifyFeedback('text', CONTEXT, undefined, 'sk-org');
			expect(readChat(fetch.mock.calls[0][1]).body).toEqual({ model, response_format: { type: 'json_object' }, ...settings });
		})
	);
});

test('a verdict with any missing, mistyped or oversized part is refused, never repaired', async () => {
	const without = (key: string) => verdictArb.map((verdict) => ({ ...verdict, [key]: undefined }));
	const badVerdictArb = fc.oneof(
		without('category'),
		without('hasAbuse'),
		without('claim'),
		fc.tuple(verdictArb, fc.constantFrom<unknown>('suggestion', '', 3, null)).map(([verdict, category]) => ({ ...verdict, category })),
		fc.tuple(verdictArb, fc.constantFrom<unknown>('yes', 1, null)).map(([verdict, hasAbuse]) => ({ ...verdict, hasAbuse })),
		fc.tuple(verdictArb, fc.constantFrom<unknown>(7, null, ['claim'], 'x'.repeat(CLAIM_MAX_LENGTH + 1))).map(([verdict, claim]) => ({ ...verdict, claim })),
		fc.tuple(verdictArb, fc.constantFrom('', '   ', '\n')).map(([verdict, claim]) => ({ ...verdict, category: 'question', claim }))
	);
	const bodyArb = fc.oneof(
		badVerdictArb.map((verdict) => ({ choices: [{ message: { content: JSON.stringify(verdict) } }] })),
		fc.constantFrom<unknown>('sorry, I cannot help', 'null', '7', '[]', undefined, null, 7, {}).map((content) => ({ choices: [{ message: { content } }] })),
		fc.constantFrom<unknown>({}, { choices: [] }, { choices: [null] }, { choices: [{}] })
	);
	await fc.assert(
		fc.asyncProperty(bodyArb, async (body) => {
			stubChat(() => new Response(JSON.stringify(body)));
			await expect(classifyFeedback('text', CONTEXT, undefined, 'sk-org')).rejects.toThrow(INVALID);
		}),
		{ numRuns: 200 }
	);
});

test('a failed or late request is an error, and without a key from the caller nothing is sent', async () => {
	type Failure = { reply: () => Response | Promise<Response>; deadlineIn?: number; key?: string; error: string | typeof DeadlineExceededError; sent: boolean };
	const answered = () => chatReply('{}');
	const failureArb: fc.Arbitrary<Failure> = fc.oneof(
		fc.tuple(fc.constantFrom(400, 401, 403, 404), fc.string()).map(([status, body]) => ({ reply: () => new Response(body, { status }), key: 'sk-org', error: `feedback failed: ${status}`, sent: true })),
		fc.constantFrom('<html>', '', 'not json', '{', 'undefined').map((body) => ({ reply: () => new Response(body), key: 'sk-org', error: 'feedback returned invalid JSON', sent: true })),
		fc.integer({ min: 30_000, max: 600_000 }).map((deadlineIn) => ({ reply: () => Promise.reject(new DeadlineExceededError()), deadlineIn, key: 'sk-org', error: DeadlineExceededError, sent: true })),
		fc.integer({ min: 1, max: 1_000_000_000 }).map((ago) => ({ reply: answered, deadlineIn: -ago, key: 'sk-org', error: DeadlineExceededError, sent: false })),
		fc.constantFrom(undefined, '').map((key) => ({ reply: answered, key, error: 'OPENAI_API_KEY is required', sent: false }))
	);
	await fc.assert(
		fc.asyncProperty(failureArb, async ({ reply, deadlineIn, key, error, sent }) => {
			const fetch = stubChat(reply);
			await expect(classifyFeedback('text', CONTEXT, deadlineIn === undefined ? undefined : Date.now() + deadlineIn, key)).rejects.toThrow(error);
			expect(fetch.mock.calls.length > 0).toBe(sent);
		})
	);
});
