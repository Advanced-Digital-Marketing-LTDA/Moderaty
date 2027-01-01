import * as fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { RuleTestInput, RuleTestRun } from './ruleTesterContract';
import { RULE_TEST_TIMEOUT_MS, runRuleTest, type RuleTesterWorker } from './ruleTesterClient';

class FakeWorker implements RuleTesterWorker {
	onmessage: ((event: { data: RuleTestRun }) => void) | null = null;
	onerror: ((event: { message?: string }) => void) | null = null;
	posted: unknown[] = [];
	terminated = 0;
	postMessage(message: unknown) { this.posted.push(message); }
	terminate() { this.terminated++; }
}

const text = fc.string();
const input: fc.Arbitrary<RuleTestInput> = fc.record({
	rules: fc.array(fc.record({ type: text, pattern: text, action: text }), { maxLength: 3 }),
	comments: fc.array(fc.record({ text, authorChannelId: text }), { maxLength: 3 })
});
const answer: fc.Arbitrary<RuleTestRun> = fc.record({ ok: fc.constant(false as const), errors: fc.array(text) });
const inTime = fc.oneof(fc.integer({ min: 0, max: RULE_TEST_TIMEOUT_MS - 1 }), fc.constant(RULE_TEST_TIMEOUT_MS - 1));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test('a worker that answers in time gets the input, its answer is returned, and it is stopped', async () => {
	await fc.assert(
		fc.asyncProperty(input, answer, inTime, async (sent, reply, after) => {
			const worker = new FakeWorker();
			const pending = runRuleTest(sent, () => worker);
			expect(worker.posted).toEqual([sent]);
			await vi.advanceTimersByTimeAsync(after);
			expect(worker.terminated).toBe(0);
			worker.onmessage?.({ data: reply });
			await expect(pending).resolves.toBe(reply);
			expect(worker.terminated).toBe(1);
			expect(vi.getTimerCount()).toBe(0);
		})
	);
});

test('a worker that fails, or never answers in time, is stopped and the check is rejected with the reason', async () => {
	await fc.assert(
		fc.asyncProperty(input, fc.string({ minLength: 1 }), inTime, async (sent, message, after) => {
			const failing = new FakeWorker();
			const failed = runRuleTest(sent, () => failing);
			const reason = failed.catch((error: Error) => error.message);
			await vi.advanceTimersByTimeAsync(after);
			failing.onerror?.({ message });
			expect(await reason).toBe(message);
			expect(failing.terminated).toBe(1);

			const silent = new FakeWorker();
			const late = expect(runRuleTest(sent, () => silent)).rejects.toThrow('too long');
			await vi.advanceTimersByTimeAsync(RULE_TEST_TIMEOUT_MS);
			await late;
			expect(silent.terminated).toBe(1);

			await expect(runRuleTest(sent, () => { throw new Error(message); })).rejects.toThrow(message);
			expect(vi.getTimerCount()).toBe(0);
		})
	);
});

test('a failure that gives no reason is still explained', async () => {
	await fc.assert(
		fc.asyncProperty(input, fc.constantFrom({}, { message: '' }, { message: undefined }), inTime, async (sent, event, after) => {
			const worker = new FakeWorker();
			const failed = expect(runRuleTest(sent, () => worker)).rejects.toThrow('failed to start');
			await vi.advanceTimersByTimeAsync(after);
			worker.onerror?.(event);
			await failed;
			expect(worker.terminated).toBe(1);
		})
	);
});
