import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	runGuardrails: vi.fn(),
	actual: undefined as unknown as (...args: unknown[]) => Promise<unknown>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock(import('@openai/guardrails'), async (importOriginal) => {
	const actual = await importOriginal();
	mocks.actual = actual.runGuardrails as never;
	return { ...actual, runGuardrails: mocks.runGuardrails };
});

import { DeadlineExceededError } from './http';
import { detectJailbreak } from './jailbreak';
import { isReasoningModel } from './openaiChat';

type Init = RequestInit & { headers: Record<string, string> };
type Client = { guardrailLlm: { chat: { completions: { create: (params: unknown, init?: RequestInit) => Promise<unknown> } } } };

const chat = (content: string, status = 200) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status, headers: { 'Content-Type': 'application/json' } });
function stubProvider(answer: () => Response) {
	const fetch = vi.fn(async (_url: URL, _init: Init) => answer());
	vi.stubGlobal('fetch', fetch);
	return fetch;
}

beforeEach(() => {
	mocks.runGuardrails.mockReset().mockImplementation((...args) => mocks.actual(...args));
	delete mocks.env.OPENAI_JAILBREAK_MODEL;
	mocks.env.OPENAI_API_KEY = 'deployment-key';
});
afterEach(() => vi.unstubAllGlobals());

const confidenceArb = fc.oneof(fc.constantFrom(0, 0.6999999, 0.7, 0.7000001, 1), fc.double({ min: 0, max: 1, noNaN: true })).map((value) => value + 0);

// The real guardrails library runs here; only the provider is stubbed.
test('the text is screened with the given key and configured model, and flagged only from 0.7 confidence', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z]{2,8}( [a-z]{2,8}){0,6}$/), fc.boolean(), confidenceArb, fc.constantFrom(undefined, 'gpt-6-luna', 'gpt-4.1-nano'), async (text, flagged, confidence, model) => {
			mocks.env.OPENAI_JAILBREAK_MODEL = model;
			const fetch = stubProvider(() => chat(JSON.stringify({ flagged, confidence })));
			expect(await detectJailbreak(text, 'sk-org')).toEqual({ flagged: flagged && confidence >= 0.7, confidence });
			const [url, init] = fetch.mock.calls[0];
			expect(url.href).toBe('https://api.openai.com/v1/chat/completions');
			expect(init.method).toBe('POST');
			expect(init.headers).toEqual({ Authorization: 'Bearer sk-org', 'Content-Type': 'application/json' });
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			const used = model ?? 'gpt-6-luna';
			expect(body.model).toBe(used);
			expect(JSON.stringify(body.messages)).toContain(text);
			expect('temperature' in body).toBe(!isReasoningModel(used));
			expect(body.reasoning_effort).toBe(isReasoningModel(used) ? 'low' : undefined);
		}),
		{ numRuns: 100 }
	);
});

test('a provider error reaches the caller with its status, and a reply that is no verdict is an error', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(400, 401, 403, 404, 422), fc.constantFrom('not json', '', '{}', '{"flagged":"no","confidence":0}'), async (status, content) => {
			stubProvider(() => chat('{"flagged":false,"confidence":0}', status));
			await expect(detectJailbreak('text', 'sk-org')).rejects.toThrow(String(status));
			stubProvider(() => chat(content));
			await expect(detectJailbreak('text', 'sk-org')).rejects.toThrow();
		}),
		{ numRuns: 100 }
	);
});

test('any malformed guardrail result is rejected', async () => {
	const validArb = fc.record({ flagged: fc.boolean(), confidence: confidenceArb }).map(({ flagged, confidence }) => ({
		tripwireTriggered: flagged && confidence >= 0.7,
		info: { guardrail_name: 'Jailbreak', flagged, confidence }
	}));
	type Valid = { tripwireTriggered: boolean; info: { guardrail_name: string; flagged: boolean; confidence: number } };
	const breaks: ((result: Valid) => unknown)[] = [
		() => [],
		(r) => [r, r],
		(r) => r,
		() => [null],
		() => ['clean'],
		(r) => [{ ...r, executionFailed: true }],
		(r) => [{ ...r, tripwireTriggered: !r.tripwireTriggered }],
		(r) => [{ info: r.info }],
		(r) => [{ ...r, info: undefined }],
		(r) => [{ ...r, info: Object.assign([], r.info) }],
		(r) => [{ ...r, info: { ...r.info, guardrail_name: 'Other' } }],
		(r) => [{ ...r, info: { ...r.info, flagged: String(r.info.flagged) } }],
		(r) => [{ ...r, info: { ...r.info, confidence: String(r.info.confidence) } }],
		(r) => [{ ...r, tripwireTriggered: false, info: { ...r.info, flagged: false, confidence: Number.NaN } }],
		(r) => [{ tripwireTriggered: r.info.flagged, info: { ...r.info, confidence: Number.POSITIVE_INFINITY } }],
		(r) => [{ ...r, tripwireTriggered: false, info: { ...r.info, confidence: -0.01 } }],
		(r) => [{ tripwireTriggered: r.info.flagged, info: { ...r.info, confidence: 1.01 } }]
	];
	await fc.assert(
		fc.asyncProperty(validArb, fc.nat(breaks.length - 1), async (valid, kind) => {
			mocks.runGuardrails.mockResolvedValueOnce([valid]);
			await expect(detectJailbreak('text', 'sk-org')).resolves.toEqual({ flagged: valid.tripwireTriggered, confidence: valid.info.confidence });
			mocks.runGuardrails.mockResolvedValueOnce(breaks[kind](valid));
			await expect(detectJailbreak('text', 'sk-org')).rejects.toThrow(/Jailbreak guardrail/);
		}),
		{ numRuns: 200 }
	);
});

test('without the caller’s key or past the deadline nothing is screened', async () => {
	const fetch = stubProvider(() => chat('{"flagged":false,"confidence":0}'));
	await expect(detectJailbreak('text', '')).rejects.toThrow('OPENAI_API_KEY is required');
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 100_000 }), async (late) => {
			await expect(detectJailbreak('text', 'sk-org', Date.now() - late)).rejects.toBeInstanceOf(DeadlineExceededError);
		})
	);
	expect(mocks.runGuardrails).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});

test('a run that crosses its deadline reports the deadline, and any earlier failure stays itself', async () => {
	vi.useFakeTimers();
	try {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 1, max: 5000 }), fc.integer({ min: 0, max: 5000 }), fc.boolean(), fc.boolean(), async (budget, extra, fails, bounded) => {
				const start = Date.now();
				const failure = new Error('provider exploded');
				const late = extra % 2 === 0;
				mocks.runGuardrails.mockImplementationOnce(async () => {
					vi.setSystemTime(start + (late ? budget + extra : budget - 1));
					if (fails) throw failure;
					return [{ tripwireTriggered: false, info: { guardrail_name: 'Jailbreak', flagged: false, confidence: 0 } }];
				});
				const run = detectJailbreak('text', 'sk-org', bounded ? start + budget : undefined);
				if (bounded && late) await expect(run).rejects.toBeInstanceOf(DeadlineExceededError);
				else if (fails) await expect(run).rejects.toBe(failure);
				else await expect(run).resolves.toEqual({ flagged: false, confidence: 0 });
			})
		);
	} finally {
		vi.useRealTimers();
	}
});

test('a signal the guardrail client passes still cancels the request', async () => {
	await fc.assert(
		fc.asyncProperty(fc.string({ minLength: 1 }), fc.string(), async (text, why) => {
			const controller = new AbortController();
			mocks.runGuardrails.mockImplementationOnce(async (_data: unknown, _bundle: unknown, context: Client) => context.guardrailLlm.chat.completions.create({}, { signal: controller.signal }));
			const fetch = vi.fn((_url: URL, init: Init) => new Promise<Response>((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })));
			vi.stubGlobal('fetch', fetch);
			const detection = detectJailbreak(text, 'sk-org');
			controller.abort(new Error(why));
			await expect(detection).rejects.toBe(controller.signal.reason);
			expect(fetch.mock.calls[0][1].signal!.aborted).toBe(true);
		})
	);
});
