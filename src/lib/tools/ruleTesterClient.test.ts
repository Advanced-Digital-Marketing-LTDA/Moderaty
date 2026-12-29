import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { RuleTestRun } from './ruleTesterContract';
import { RULE_TEST_TIMEOUT_MS, runRuleTest, type RuleTesterWorker } from './ruleTesterClient';

class FakeWorker implements RuleTesterWorker {
	onmessage: ((event: { data: RuleTestRun }) => void) | null = null;
	onerror: ((event: { message?: string }) => void) | null = null;
	posted: unknown[] = [];
	terminated = 0;
	postMessage(message: unknown) { this.posted.push(message); }
	terminate() { this.terminated++; }
}

const input = { rules: [{ type: 'keyword', pattern: 'spam', action: 'hold' }], comments: [{ text: 'spam', authorChannelId: '' }] };
const run: RuleTestRun = { ok: true, results: [{ text: 'spam', match: null }] };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test('sends the input to the worker, returns its answer and stops the worker', async () => {
	const worker = new FakeWorker();
	const pending = runRuleTest(input, () => worker);
	expect(worker.posted).toEqual([input]);
	expect(worker.terminated).toBe(0);
	worker.onmessage?.({ data: run });
	await expect(pending).resolves.toBe(run);
	expect(worker.terminated).toBe(1);
	expect(vi.getTimerCount()).toBe(0);
});

test('rejects with the worker error and stops the worker', async () => {
	const worker = new FakeWorker();
	const pending = runRuleTest(input, () => worker);
	worker.onerror?.({ message: 'script failed to load' });
	await expect(pending).rejects.toThrow('script failed to load');
	expect(worker.terminated).toBe(1);
});

test('stops a check that runs past the time limit, and not before', async () => {
	const worker = new FakeWorker();
	const pending = runRuleTest(input, () => worker);
	const outcome = expect(pending).rejects.toThrow(/took too long/);
	await vi.advanceTimersByTimeAsync(RULE_TEST_TIMEOUT_MS - 1);
	expect(worker.terminated).toBe(0);
	await vi.advanceTimersByTimeAsync(1);
	await outcome;
	expect(worker.terminated).toBe(1);
});

test('rejects when the browser cannot start a worker', async () => {
	await expect(runRuleTest(input, () => { throw new Error('no workers here'); })).rejects.toThrow('no workers here');
});
