import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '../src/lib/server/testarbitraries';
import { CronTickProblemsError, cronTransportError, formatTickFailure, parseDriverArgs, pingHealthcheck, scheduleTicks, tickOnce } from './dev-cron.mjs';
import { bodyOf, brokenReply, expectClean, expectVerdict, networkFailureArb, replyArb, responseTo, RUN_ID, SECRET } from './test-fixtures/cron-replies.mjs';
import { runNode, runScript, temporaryFolders } from './test-fixtures/run-script.mjs';

const folder = temporaryFolders('dev-cron');
const MONITOR = 'http://monitor.example/ping';
let fetch;
let log;
let warn;
let error;

beforeEach(reset);
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function reset() {
	vi.stubEnv('APP_URL', 'http://app.example');
	vi.stubEnv('CRON_SECRET', SECRET);
	vi.stubEnv('HEALTHCHECK_PING_URL', undefined);
	fetch = vi.fn();
	vi.stubGlobal('fetch', fetch);
	log = vi.spyOn(console, 'log').mockReset().mockImplementation(() => {});
	warn = vi.spyOn(console, 'warn').mockReset().mockImplementation(() => {});
	error = vi.spyOn(console, 'error').mockReset().mockImplementation(() => {});
}

test('a tick fails exactly when the reply holds something for the operator, and an answering app is told apart from a silent one', async () => {
	await fc.assert(
		fc.asyncProperty(replyArb, async (reply) => {
			reset();
			fetch.mockResolvedValue(responseTo(reply));
			const outcome = await expectVerdict(tickOnce, reply, { log, warn });
			expect(fetch).toHaveBeenCalledTimes(1);
			if (outcome.error) expect(outcome.error instanceof CronTickProblemsError).toBe(reply.verdict === 'problems');
			else expect(outcome.value).toEqual(reply.payload);
			// The tick's log line carries a problem summary exactly when there is something to name.
			const named = (reply.verdict === 'problems' && !reply.says.includes('no safe diagnostic')) || Boolean(reply.logs?.length);
			const { problems } = JSON.parse(log.mock.calls[0][0].split(' tick → ')[1]);
			expect(problems === undefined).toBe(!named);
			if (named) expect(problems).toEqual(expect.stringMatching(/\S/));
			if (outcome.error) expect(outcome.error.message.includes('ok:false')).toBe(reply.says.includes('ok:false'));
			if (reply.verdict === 'owner') for (const { error: category } of Object.values(reply.payload.results)) expect(warn.mock.calls[0][0]).toContain(category);
		}),
		{ numRuns: 400 }
	);
});

test('the secret travels in a header to the configured app, or to the local one, and never in the address', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.webAuthority().map((host) => `http://${host}`), { nil: undefined }), fc.stringMatching(/^[a-z0-9]{8,20}$/), async (app, secret) => {
			reset();
			vi.stubEnv('APP_URL', app);
			vi.stubEnv('CRON_SECRET', secret);
			const limit = vi.spyOn(AbortSignal, 'timeout').mockClear();
			fetch.mockResolvedValue(responseTo({ status: 200, payload: { ok: true, results: {} } }));
			await tickOnce();
			const [[address, { headers, signal }]] = fetch.mock.calls;
			expect(address).toBe(`${app ?? 'http://localhost:5173'}/api/cron`);
			expect(headers).toEqual({ Authorization: `Bearer ${secret}` });
			// Longer than the endpoint's own 20 seconds, and over before the next minute's tick.
			expect(signal).toBe(limit.mock.results[0].value);
			expect(limit.mock.calls[0][0]).toBeGreaterThan(20_000);
			expect(limit.mock.calls[0][0]).toBeLessThan(60_000);
			for (const missing of ['', undefined]) {
				vi.stubEnv('CRON_SECRET', missing);
				await expect(tickOnce()).rejects.toThrow('CRON_SECRET');
			}
			expect(fetch).toHaveBeenCalledTimes(1);
		})
	);
});

test('an unreachable app and a reply that breaks off are told apart, each with its network cause, and neither is tried again', async () => {
	await fc.assert(
		fc.asyncProperty(networkFailureArb, fc.constantFrom(undefined, 200, 503), async ({ code, error: cause }, status) => {
			reset();
			if (status === undefined) fetch.mockRejectedValue(cause);
			else fetch.mockResolvedValue(brokenReply(status, cause));
			const failure = await tickOnce().catch((thrown) => thrown);
			expectClean(failure.message);
			expect(failure).not.toBeInstanceOf(CronTickProblemsError);
			const words = failure.message.split(' ');
			const operation = status === undefined ? 'cron_request' : 'cron_response_body';
			for (const word of [`code=${code}`, 'syscall=connect', 'service=cron', `operation=${operation}`]) expect(words).toContain(word);
			expect(failure.message).not.toContain('undefined');
			expect(failure.message).toContain(status === undefined ? 'unreachable' : `body read failed (HTTP ${status})`);
			expect(fetch).toHaveBeenCalledTimes(1);
		})
	);
});

test('a status that is no HTTP status is left out of a transport error', () => {
	fc.assert(
		fc.property(fc.oneof(fc.integer(), fc.constantFrom(Object(503), `503 ${SECRET}`, '503', null, NaN)), (status) => {
			const { message } = cronTransportError(new Error(SECRET), { status });
			expectClean(message);
			expect(message.includes('HTTP')).toBe(Number.isInteger(status) && status >= 100 && status < 600);
		})
	);
});

test('a summary of any length stays bounded, on one line, with the run and the failed lease release first', () => {
	const operationArb = fc.constantFrom(['sweepError', 'consent_retention'], ['autoTopupSweepError', 'auto_topup'], ['zeroCreditSweepError', 'zero_credit']);
	const diagnosticArb = fc.record({ name: operationArb, causes: fc.array(fc.constant({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', message: SECRET }), { maxLength: 8, size: 'max' }) })
		.map(({ name: [sweep, operation], causes }) => ({ sweep, operation, causes, category: 'network', code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', message: SECRET }));
	const wordsArb = fc.string({ unit: fc.constantFrom('x', ' ', '\r', '\n', '\u2028', '\u2029'), minLength: 1, maxLength: 900, size: 'max' });
	fc.assert(
		fc.property(fc.array(diagnosticArb, { maxLength: 19, size: 'max' }), fc.option(fc.nat()), fc.array(wordsArb.map((words) => `p${words}`), { maxLength: 30, size: 'max' }), fc.constantFrom(RUN_ID, `${SECRET}\r\n`, undefined), (others, release, problems, cronRunId) => {
			const failureDiagnostics = [...others];
			if (release !== null) failureDiagnostics.splice(release % (others.length + 1), 0, { sweep: 'leaseRelease', operation: 'lease_release', category: 'database' });
			const summary = formatTickFailure({ cronRunId, failureDiagnostics }, problems);
			expectClean(summary);
			expect(summary.length).toBeLessThanOrEqual(5_500);
			// A reply with nothing wrong in it has no summary.
			for (const quiet of [null, {}, { cronRunId, failureDiagnostics: [] }]) expect(formatTickFailure(quiet, [])).toBe('');
			if (failureDiagnostics.length + problems.length === 0) expect(summary).toBe('');
			else {
				const details = summary.split('; ');
				expect(details[0] === `run=${RUN_ID}`).toBe(cronRunId === RUN_ID);
				if (cronRunId === RUN_ID) details.shift();
				const wanted = [...(release === null ? [] : ['leaseRelease']), ...others.map(({ sweep }) => sweep)];
				const truncated = details.at(-1) === 'details truncated';
				const shown = details.filter((detail) => /^\w+: /.test(detail)).map((detail) => detail.split(':')[0]);
				expect(shown).toEqual(truncated ? wanted.slice(0, shown.length) : wanted);
				if (truncated) expect(summary.length).toBeGreaterThan(5_400);
				else {
					expect(details).toHaveLength(wanted.length + problems.length);
					// A line break becomes a space, so words stay apart.
					expect(details.slice(wanted.length)).toEqual(problems.map((problem) => problem.replace(/[\r\n\u2028\u2029]/g, ' ').slice(0, 500)));
				}
				// The cut may fall inside the separator that follows a full-length detail.
				for (const detail of details) expect((truncated ? detail.replace(/;$/, '') : detail).length).toBeLessThanOrEqual(500);
			}
		}),
		{ numRuns: 200 }
	);
});

test('the monitor is pinged only when configured, gets a problem report as the body, and never fails a tick', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.string(), { nil: undefined }), fc.option(fc.oneof(fc.integer({ min: 200, max: 599 }), networkFailureArb), { nil: 'unset' }), async (report, monitor) => {
			reset();
			vi.stubEnv('HEALTHCHECK_PING_URL', monitor === 'unset' ? undefined : MONITOR);
			if (typeof monitor === 'number') fetch.mockResolvedValue({ status: monitor, ok: monitor < 300 });
			else fetch.mockRejectedValue(monitor.error);
			await pingHealthcheck(report);
			expect(fetch).toHaveBeenCalledTimes(monitor === 'unset' ? 0 : 1);
			if (monitor !== 'unset') {
				const [address, { signal, ...request }] = fetch.mock.calls[0];
				expect(address).toBe(MONITOR);
				expect(signal).toBeInstanceOf(AbortSignal);
				expect(request).toEqual(report === undefined ? {} : { method: 'POST', body: report });
			}
			const failed = monitor !== 'unset' && !(monitor < 300);
			expect(error).toHaveBeenCalledTimes(failed ? 1 : 0);
			if (failed) {
				const line = error.mock.calls[0].join(' ');
				expectClean(line);
				expect(error.mock.calls[0][0]).toMatch(/^healthcheck /);
				expect(line).not.toContain('undefined');
				if (typeof monitor === 'number') expect(line).toContain(String(monitor));
				else for (const word of [`code=${monitor.code}`, 'operation=healthcheck_ping', 'service=monitoring']) expect(line.split(' ')).toContain(word);
			}
		})
	);
});

test('only a whole number of milliseconds that a timer can hold is accepted, in any order with --once', () => {
	fc.assert(
		fc.property(fc.oneof(fc.integer({ min: -10, max: 10 }), fc.integer({ min: 2_147_483_637, max: 2_147_483_657 }), fc.integer({ min: 1, max: 2_147_483_647 })), fc.boolean(), fc.boolean(), fc.stringMatching(/^[a-z-]{1,8}$/), (ms, once, first, junk) => {
			const args = (...value) => (first ? [...(once ? ['--once'] : []), '--interval-ms', ...value] : ['--interval-ms', ...value, ...(once ? ['--once'] : [])]);
			expect(parseDriverArgs(args(String(ms)))).toEqual(ms > 0 && ms <= 2_147_483_647 ? { once, intervalMs: ms } : null);
			for (const bad of [args(junk), args(`${ms}${junk}`), args(), [...args('5'), junk]]) expect(parseDriverArgs(bad)).toBeNull();
			const usual = parseDriverArgs(once ? ['--once'] : []);
			expect(usual).toEqual({ once, intervalMs: 60_000 });
		})
	);
});

test('ticks never overlap: the next one is armed, at the same interval, only when the current one has ended', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 100_000 }), fc.integer({ min: 1, max: 6 }), async (interval, rounds) => {
			const armed = [];
			const ends = [];
			scheduleTicks(() => new Promise((resolve) => { ends.push(resolve); }), interval, (step, ms) => armed.push([step, ms]));
			for (let round = 1; round <= rounds; round++) {
				expect(armed).toHaveLength(round);
				expect(armed[round - 1][1]).toBe(interval);
				expect(ends).toHaveLength(round - 1);
				armed[round - 1][0]();
				await Promise.resolve();
				expect(armed).toHaveLength(round);
				ends[round - 1]();
				await vi.waitFor(() => expect(armed).toHaveLength(round + 1), { interval: 1 });
			}
		}),
		{ numRuns: 100 }
	);
});

/** Runs the driver as the scheduler does, with every request answered from a fixture file. */
async function runDriver(reply, { args = ['--once'], ...options } = {}) {
	const fixture = join(folder(), 'response.json');
	writeFileSync(fixture, JSON.stringify(reply));
	return runNode(['--import', fileURLToPath(new URL('test-fixtures/cron-fetch.mjs', import.meta.url)), fileURLToPath(new URL('dev-cron.mjs', import.meta.url)), ...args], {
		env: { CRON_SECRET: SECRET, APP_URL: 'http://app.example', HEALTHCHECK_PING_URL: MONITOR, MODERATY_CRON_FIXTURE_PATH: fixture }, ...options
	});
}

test('--once exits 1 on anything for the operator, and pings the monitor whenever the app answered', async () => {
	const bodylessArb = fc.constantFrom(204, 205, 304).map((status) => ({ verdict: 'foreign', status, payload: null }));
	const replies = fc.oneof({ weight: 5, arbitrary: replyArb.filter((reply) => 'payload' in reply) }, bodylessArb);
	await fc.assert(
		fc.asyncProperty(replies, async (reply) => {
			const run = await runDriver({ payload: JSON.parse(bodyOf(reply)), status: reply.status });
			expect(run.code, run.output).toBe(['problems', 'foreign'].includes(reply.verdict) ? 1 : 0);
			expect(run.stderr).toContain(`fixture-requests=${reply.verdict === 'foreign' ? 1 : 2}`);
			for (const line of run.output.split('\n')) expectClean(line);
			expect(/cron tick failed: \S/.test(run.stderr)).toBe(run.code === 1);
		}),
		{ numRuns: 100 }
	);
});

test('without --once the driver keeps ticking after any verdict, and wrong arguments stop it before the first tick', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(true, false), async (ok) => {
			const running = await runDriver({ payload: { ok, results: {} }, status: 200 }, { args: ['--interval-ms', '5'], timeout: 1_500 });
			expect(running.output.match(/ tick → /g).length).toBeGreaterThan(2);
			const wrong = await runDriver({ payload: { ok, results: {} }, status: 200 }, { args: ['--interval-ms', '0'] });
			expect(wrong.code).toBe(1);
			expect(wrong.stderr).toMatch(/Usage.*fixture-requests=0/s);
		}),
		{ numRuns: 100 }
	);
}, 470_000);

test('the fixture takes only a real status, so a reply can never run as code', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('200', 199, 600, 200.5, null, '200, x: console.error("ran")'), async (status) => {
			const run = await runDriver({ payload: { ok: true, results: {} }, status });
			expect(run.code).toBe(1);
			expect(run.stderr).toContain('Invalid cron fixture status');
			expect(run.stderr).not.toMatch(/^ran$|fixture-requests=/m);
		}),
		{ numRuns: 100 }
	);
});

test('the driver loads where the container has only scripts/ and package.json, and asks nothing of the network', async () => {
	const runtime = folder();
	mkdirSync(join(runtime, 'scripts'));
	cpSync(fileURLToPath(new URL('.', import.meta.url)), join(runtime, 'scripts'), { recursive: true });
	writeFileSync(join(runtime, 'package.json'), '{"type":"module"}');
	const driver = pathToFileURL(join(runtime, 'scripts/dev-cron.mjs')).href;
	await fc.assert(
		fc.asyncProperty(fc.option(fc.webAuthority(), { nil: '' }), async (host) => {
			const env = { APP_URL: host && `http://${host}`, CRON_SECRET: '' };
			expect(await runNode(['--input-type=module', '-e', `globalThis.fetch = () => { throw new Error('called the network'); }; await import('${driver}');`], { env })).toMatchObject({ code: 0, output: '' });
			expect((await runScript('dev-cron', { args: ['--once'], env })).stderr).toContain('CRON_SECRET is not set');
		})
	);
}, 300_000);
