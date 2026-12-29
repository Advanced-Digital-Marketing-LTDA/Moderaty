import type { RuleTestInput, RuleTestRun } from './ruleTesterContract';

/** Long enough to download the regex checker on a slow connection and check several patterns. */
export const RULE_TEST_TIMEOUT_MS = 60_000;

/** The part of Worker this client uses. */
export type RuleTesterWorker = Pick<Worker, 'onmessage' | 'onerror' | 'postMessage' | 'terminate'>;

/** Runs one test in a fresh worker and always stops it. Rejects when the worker can't start, fails, or runs too long. */
export function runRuleTest(input: RuleTestInput, createWorker: () => RuleTesterWorker): Promise<RuleTestRun> {
	return new Promise((resolve, reject) => {
		const worker = createWorker();
		const finish = (settle: () => void) => {
			clearTimeout(timer);
			worker.terminate();
			settle();
		};
		const timer = setTimeout(() => finish(() => reject(new Error('the rule check took too long'))), RULE_TEST_TIMEOUT_MS);
		worker.onmessage = (event) => finish(() => resolve(event.data));
		worker.onerror = (event) => finish(() => reject(new Error(event.message || 'the rule checker failed to start')));
		worker.postMessage(input);
	});
}
