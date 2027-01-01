import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';
import { assertBeforeDeadline, DeadlineExceededError, fetchSingleAttempt, fetchWithRetry, HttpResponseError, HttpTransportError, jsonResponse, RequestNotSentError } from './http';
import './testarbitraries';

const URL_ = 'https://example.test';
const START = Date.parse('2026-05-05T00:00:00.000Z');

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** Fresh fake clock. Returns the delays the retry loop slept for. */
function clock() {
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.useFakeTimers();
	vi.setSystemTime(START);
	const timers = vi.spyOn(globalThis, 'setTimeout');
	return () => timers.mock.calls.map(([, delay]) => delay);
}

/** Runs the request while the fake clock moves, and returns what it resolved or rejected with. */
async function settle(request: Promise<unknown>): Promise<unknown> {
	const outcome = request.then((value) => value, (error: unknown) => error);
	await vi.runAllTimersAsync();
	return outcome;
}

const networkArb = fc.constantFrom('TypeError', 'AbortError', 'TimeoutError', 'NetworkError');
const networkFailure = (name: string) => (name === 'TypeError' ? new TypeError('fetch failed') : new DOMException('dropped', name));

const replyArb = fc.oneof(fc.constantFrom(200, 204, 301, 400, 401, 403, 404, 429, 500, 502, 503, 599), networkArb);
const retried = (reply: number | string) => typeof reply === 'string' || reply === 429 || reply >= 500;
const respond = (status: number) => new Response(null, { status });

test('only throttling, server errors and network failures are retried, at most three times', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(replyArb, { minLength: 4, maxLength: 4 }), async (replies) => {
			clock();
			const fetch = vi.fn(async () => {
				const reply = replies[fetch.mock.calls.length - 1];
				if (typeof reply === 'string') throw networkFailure(reply);
				return respond(reply);
			});
			vi.stubGlobal('fetch', fetch);

			const outcome = await settle(fetchWithRetry(URL_));

			const first = replies.findIndex((reply) => !retried(reply));
			const last = first === -1 ? 3 : first;
			expect(fetch).toHaveBeenCalledTimes(last + 1);
			const final = replies[last];
			if (typeof final === 'string') expect(outcome).toBeInstanceOf(HttpTransportError);
			else expect((outcome as Response).status).toBe(final);
		})
	);
});

const retryAfterArb = fc.oneof(
	fc.record({ kind: fc.constant('seconds' as const), value: fc.integer({ min: -5, max: 60 }) }),
	fc.record({ kind: fc.constant('date' as const), value: fc.integer({ min: -60, max: 60 }) }),
	fc.record({ kind: fc.constant('junk' as const), value: fc.constantFrom('soon', 'later', '') }),
	fc.record({ kind: fc.constant('none' as const), value: fc.constant(null) })
);

test('each retry waits as long as Retry-After asks, else doubles from a second, and never past the deadline', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(retryAfterArb, { minLength: 3, maxLength: 3 }), fc.option(fc.integer({ min: 1, max: 30_000 })), async (headers, budget) => {
			const slept = clock();
			const deadline = budget === null ? undefined : START + budget;
			const fetch = vi.fn(async () => {
				const header = headers[fetch.mock.calls.length - 1];
				if (!header || header.kind === 'none') return new Response('', { status: 429 });
				const value = header.kind === 'seconds' ? String(header.value) : header.kind === 'date' ? new Date(Date.now() + header.value * 1000).toUTCString() : header.value;
				return new Response('', { status: 429, headers: { 'Retry-After': value } });
			});
			vi.stubGlobal('fetch', fetch);

			const outcome = await settle(fetchWithRetry(URL_, {}, deadline));

			const waits: number[] = [];
			let elapsed = 0;
			for (const [attempt, header] of headers.entries()) {
				const asked = header.kind === 'seconds' || header.kind === 'date' ? Math.max(0, header.value * 1000) : Math.min(1000 * 2 ** attempt, 10_000);
				const wait = budget === null ? asked : Math.min(asked, budget - elapsed);
				waits.push(wait);
				elapsed += wait;
				if (budget !== null && elapsed >= budget) break;
			}
			expect(slept()).toEqual(waits);
			if (budget !== null && elapsed >= budget) {
				expect(outcome).toBeInstanceOf(DeadlineExceededError);
				expect(fetch).toHaveBeenCalledTimes(waits.length);
			} else {
				expect((outcome as Response).status).toBe(429);
				expect(fetch).toHaveBeenCalledTimes(4);
			}
		})
	);
});

test('a deadline already reached sends nothing, and each request is given only the time left, up to ten seconds', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: -20_000, max: 20_000 }), async (left) => {
			clock();
			const timeout = vi.spyOn(AbortSignal, 'timeout');
			const fetch = vi.fn(async () => new Response(''));
			vi.stubGlobal('fetch', fetch);
			const deadline = START + left;

			const single = await settle(fetchSingleAttempt(URL_, {}, deadline));
			const bounded = await settle(fetchWithRetry(URL_, {}, deadline));

			if (left <= 0) {
				expect(single).toBeInstanceOf(RequestNotSentError);
				expect((single as Error).name).toBe(RequestNotSentError.name);
				expect((single as Error).cause).toBeInstanceOf(DeadlineExceededError);
				expect(bounded).toBeInstanceOf(DeadlineExceededError);
				expect(() => assertBeforeDeadline(deadline)).toThrow(DeadlineExceededError);
				expect(fetch).not.toHaveBeenCalled();
			} else {
				expect((single as Response).ok && (bounded as Response).ok).toBe(true);
				expect(() => assertBeforeDeadline(deadline)).not.toThrow();
				expect(timeout.mock.calls).toEqual([[Math.min(10_000, left)], [Math.min(10_000, left)]]);
			}
			expect(() => assertBeforeDeadline()).not.toThrow();
		})
	);
});

test('a failure in flight is a deadline once time is up, a transport failure before that, and anything else unchanged', async () => {
	await fc.assert(
		fc.asyncProperty(fc.oneof(networkArb, fc.constant('other')), fc.integer({ min: 1, max: 5_000 }), fc.integer({ min: -100, max: 100 }), async (name, budget, past) => {
			clock();
			const cause = name === 'other' ? new RangeError('bug') : networkFailure(name);
			const fetch = vi.fn(async () => {
				vi.setSystemTime(START + Math.max(0, budget + past));
				throw cause;
			});
			vi.stubGlobal('fetch', fetch);

			const outcome = await fetchSingleAttempt(URL_, {}, START + budget).catch((error: unknown) => error);

			if (Math.max(0, budget + past) >= budget) expect(outcome).toBeInstanceOf(DeadlineExceededError);
			else if (name === 'other') expect(outcome).toBe(cause);
			else {
				expect(outcome).toBeInstanceOf(HttpTransportError);
				expect((outcome as Error).cause).toBe(cause);
			}
			expect(fetch).toHaveBeenCalledTimes(1);
		})
	);
});

test('the caller’s abort signal stays in charge of the request and is never retried', async () => {
	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.string(), async (before, why) => {
			clock();
			const controller = new AbortController();
			const reason = new DOMException(why, 'AbortError');
			if (before) controller.abort(reason);
			const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
				controller.abort(reason);
				expect(init?.signal?.aborted).toBe(true);
				throw init!.signal!.reason;
			});
			vi.stubGlobal('fetch', fetch);

			expect(await settle(fetchWithRetry(URL_, { signal: controller.signal }))).toBe(reason);
			expect(fetch).toHaveBeenCalledTimes(1);
		})
	);
});

test('a response body is read as JSON only when the status is good and the body parses', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(200, 201, 400, 404, 500),
			fc.oneof(fc.jsonValue().map((value) => JSON.stringify(value)), fc.stringMatching(/^<[a-z]{1,10}>$/)),
			fc.stringMatching(/^[a-z. ]{1,20}$/),
			async (status, body, label) => {
				const outcome = await jsonResponse(new Response(body, { status }), label).catch((error: unknown) => error);

				if (status >= 400) expect(outcome).toEqual(new HttpResponseError(`${label} failed: ${status} ${body}`));
				else if (body.startsWith('<')) expect(outcome).toEqual(new HttpResponseError(`${label} returned invalid JSON`));
				else expect(outcome).toEqual(JSON.parse(body));
			}
		)
	);
	await fc.assert(
		fc.asyncProperty(networkArb, async (name) => {
			const response = new Response('');
			response.text = () => Promise.reject(networkFailure(name));
			await expect(jsonResponse(response, 'label')).rejects.toBeInstanceOf(HttpTransportError);
		})
	);
});
