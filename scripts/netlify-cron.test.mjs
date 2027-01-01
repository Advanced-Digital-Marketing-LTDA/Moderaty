import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '../src/lib/server/testarbitraries';
import { brokenReply, expectClean, expectVerdict, networkFailureArb, replyArb, responseTo, SECRET } from './test-fixtures/cron-replies.mjs';
import handler, { config } from '../netlify/functions/cron.mjs';

const APP = 'https://app.example';
let fetch;
let log;
let warn;

beforeEach(reset);
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function reset() {
	vi.stubEnv('APP_URL', APP);
	vi.stubEnv('CRON_SECRET', SECRET);
	fetch = vi.fn();
	vi.stubGlobal('fetch', fetch);
	log = vi.spyOn(console, 'log').mockReset().mockImplementation(() => {});
	warn = vi.spyOn(console, 'warn').mockReset().mockImplementation(() => {});
}

test('the schedule asks for a run every minute, or at a fixed step of minutes', () => {
	expect(config.schedule).toMatch(/^\*(\/\d+)? \* \* \* \*$/);
});

test('an invocation fails exactly when the reply holds something for the operator, and says what', async () => {
	await fc.assert(
		fc.asyncProperty(replyArb, async (reply) => {
			reset();
			fetch.mockResolvedValue(responseTo(reply));
			await expectVerdict(handler, reply, { log, warn });
			expect(fetch).toHaveBeenCalledTimes(1);
		}),
		{ numRuns: 400 }
	);
});

test('the secret travels in a header to the app\'s own address, and never in the address', async () => {
	await fc.assert(
		fc.asyncProperty(fc.webUrl(), fc.stringMatching(/^[a-z0-9]{8,20}$/), async (app, secret) => {
			reset();
			vi.stubEnv('APP_URL', app);
			vi.stubEnv('CRON_SECRET', secret);
			fetch.mockResolvedValue(responseTo({ status: 200, payload: { ok: true, results: {} } }));
			await handler();
			const [[endpoint, { headers }]] = fetch.mock.calls;
			expect(String(endpoint)).toBe(`${new URL(app).origin}/api/cron`);
			expect(headers).toEqual({ authorization: `Bearer ${secret}` });
		})
	);
});

test('a missing or unusable setting is named, and nothing is called', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('APP_URL', 'CRON_SECRET'), fc.constantFrom('', undefined), fc.stringMatching(/^[a-z ]{1,10}$/), async (name, value, junk) => {
			reset();
			vi.stubEnv(name, value);
			await expect(handler()).rejects.toThrow(name);
			reset();
			vi.stubEnv('APP_URL', junk);
			await expect(handler()).rejects.toThrow('APP_URL');
			expect(fetch).not.toHaveBeenCalled();
		})
	);
});

test('an unreachable app and a reply that breaks off are told apart, each with its network cause', async () => {
	await fc.assert(
		fc.asyncProperty(networkFailureArb, fc.constantFrom(undefined, 200, 503), async ({ code, error }, status) => {
			reset();
			if (status === undefined) fetch.mockRejectedValue(error);
			else fetch.mockResolvedValue(brokenReply(status, error));
			const failure = await handler().catch((thrown) => thrown);
			expectClean(failure.message);
			expect(failure.message).toContain(code);
			expect(failure.message).toContain(status === undefined ? 'unreachable' : `body read failed (HTTP ${status})`);
			expect(fetch).toHaveBeenCalledTimes(1);
		})
	);
});

test('a run ends before Netlify stops it, wherever the app stalls, and not while the app may still be working', async () => {
	const aborted = (signal, act) => signal.addEventListener('abort', () => act(new DOMException('The operation was aborted', 'AbortError')));
	await fc.assert(
		fc.asyncProperty(fc.option(fc.integer({ min: 0, max: 20_000 })), async (answersAfter) => {
			reset();
			vi.useFakeTimers();
			fetch.mockImplementation((_endpoint, { signal }) => new Promise((resolve, reject) => {
				if (answersAfter === null) aborted(signal, reject);
				else setTimeout(() => resolve(new Response(new ReadableStream({ start: (controller) => aborted(signal, (error) => controller.error(error)) }))), answersAfter);
			}));
			let failure = null;
			const run = handler().catch((error) => { failure = error; });
			// The endpoint may use 20 seconds; Netlify stops the function after 26.
			await vi.advanceTimersByTimeAsync(20_000);
			expect(failure).toBeNull();
			await vi.advanceTimersByTimeAsync(5_999);
			expect(failure).toBeInstanceOf(Error);
			expect(failure.message).toContain('timeout');
			await run;
			expect(vi.getTimerCount()).toBe(0);
			vi.useRealTimers();
		}),
		{ numRuns: 100 }
	);
});
