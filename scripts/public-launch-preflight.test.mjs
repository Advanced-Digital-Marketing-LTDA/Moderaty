import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import '../src/lib/server/testarbitraries';
import { runPreflight } from './public-launch-preflight.mjs';
import { runScript } from './test-fixtures/run-script.mjs';

const LIMIT = 4096;
const CANARY = 'canary-value';
const shaArb = fc.stringMatching(/^[a-f0-9]{40}$/);
const originArb = fc.stringMatching(/^[a-z]{1,10}\.example(:8443)?$/).map((host) => `https://${host}`);
const mixedCase = (text, upper) => (upper ? text.toUpperCase() : text);

/** Serves the text in pieces of the given size and notes whether the reader stopped early. */
function streamOf(text, step) {
	const bytes = new TextEncoder().encode(text);
	const seen = { sent: 0, cancelled: false };
	const body = new ReadableStream(
		{
			pull(controller) {
				if (seen.sent >= bytes.length) return controller.close();
				controller.enqueue(bytes.slice(seen.sent, seen.sent + step));
				seen.sent += step;
			},
			cancel: () => {
				seen.cancelled = true;
			}
		},
		{ highWaterMark: 0 }
	);
	return { body, seen };
}

/** How one endpoint answers, and what the check must then say. `good` builds the body that passes. */
const answerArb = (good, wrong) =>
	fc.oneof(
		fc.record({ kind: fc.constant('good'), status: fc.constant(200), text: good }),
		fc.record({ kind: fc.constant('wrong'), status: fc.constant(200), text: wrong }),
		fc.record({ kind: fc.constant('status'), status: fc.integer({ min: 201, max: 599 }).filter((status) => ![204, 205, 304].includes(status)), text: good.map((text) => text + CANARY) }),
		fc.record({ kind: fc.constant('silent'), status: fc.constant(0), text: fc.constant(CANARY) }),
		// Too large by bytes: a passing body with padding, in letters of one or two bytes.
		fc.record({ kind: fc.constant('large'), status: fc.constant(200), text: fc.tuple(good, fc.constantFrom(' ', 'é'), fc.integer({ min: LIMIT + 1, max: LIMIT * 4 })).map(([text, letter, size]) => text + letter.repeat(Math.ceil(size / Buffer.byteLength(letter)))) })
	);

const padding = fc.tuple(fc.constantFrom('', ' ', '\n'), fc.constantFrom('', '\n', ' \n'));
const healthArb = answerArb(
	fc.tuple(padding, fc.dictionary(fc.stringMatching(/^[a-r]{1,5}$/), fc.string({ maxLength: 20 }), { maxKeys: 3 }), fc.boolean()).map(([[before, after], extra, full]) => {
		const text = `${before}${JSON.stringify({ ...extra, status: 'ok' })}${after}`;
		return full ? text + ' '.repeat(LIMIT - Buffer.byteLength(text)) : text;
	}),
	fc.oneof(
		fc.stringMatching(/^[a-z]{1,10}$/).filter((status) => status !== 'ok').map((status) => JSON.stringify({ status, detail: CANARY })),
		fc.constantFrom('', '{}', '[]', 'null', '"ok"', '[{"status":"ok"}]', '{"status":true}', '{"status":"OK"}', `<html>${CANARY}</html>`, `{"status":"ok"}${CANARY}`)
	)
);
const scenarioArb = fc.record({ origin: originArb, sha: shaArb, upper: fc.boolean(), step: fc.integer({ min: 1, max: 5000 }) }).chain((base) =>
	fc.record({
		...Object.fromEntries(Object.entries(base).map(([key, value]) => [key, fc.constant(value)])),
		health: healthArb,
		release: answerArb(
			fc.tuple(padding, fc.boolean()).map(([[before, after], upper]) => `${before}${mixedCase(base.sha, upper)}${after}`),
			fc.oneof(shaArb.filter((sha) => sha !== base.sha), fc.constantFrom('', 'unknown', base.sha.slice(1), `${base.sha}0`, `g${base.sha.slice(1)}`, `<html>${CANARY}</html>`))
		)
	})
);

test('a release passes only when its database is healthy and it serves the expected commit, and nothing it says is repeated', async () => {
	await fc.assert(
		fc.asyncProperty(scenarioArb, async ({ origin, sha, upper, step, ...answers }) => {
			const streams = [];
			const fetch = vi.fn(async (url) => {
				const answer = new URL(url).pathname === '/api/health' ? answers.health : answers.release;
				if (answer.kind === 'silent') throw new Error(CANARY);
				const stream = streamOf(answer.text, step);
				streams.push({ kind: answer.kind, seen: stream.seen });
				return new Response(stream.body, { status: answer.status });
			});
			const report = await runPreflight(origin, mixedCase(sha, upper), fetch);

			const passes = Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, answer.kind === 'good']));
			expect(Object.fromEntries(report.checks.map((check) => [check.name, check.ok]))).toEqual(passes);
			expect(report.ok).toBe(passes.health && passes.release);
			expect(report).toMatchObject({ origin, expectedCommit: sha });
			expect(JSON.stringify(report)).not.toContain(CANARY);
			for (const check of report.checks) {
				const answer = answers[check.name];
				expect(check.httpStatus).toBe(answer.kind === 'silent' ? undefined : answer.status);
				expect(check.detail.trim()).not.toBe('');
				expect(check.elapsedMs).toBeGreaterThanOrEqual(0);
			}
			const served = answers.release.text.trim().toLowerCase();
			expect(report.checks[1].observedCommit).toBe(answers.release.status === 200 && /^[a-f0-9]{40}$/.test(served) && answers.release.kind !== 'large' ? served : undefined);
			for (const { kind, seen } of streams) {
				if (kind === 'large' || kind === 'status') expect(seen.sent).toBeLessThanOrEqual(LIMIT + step);
				if (kind === 'status') expect(seen.cancelled).toBe(true);
			}

			const requests = fetch.mock.calls.map(([url, options]) => ({ url: new URL(url), options }));
			expect(requests.map(({ url }) => url.origin + url.pathname)).toEqual([`${origin}/api/health`, `${origin}/__moderaty_commit.txt`]);
			// The commit marker is asked for past any cache.
			const busters = [...requests[1].url.searchParams];
			expect(busters).toHaveLength(1);
			for (const part of busters[0]) expect(part).not.toBe('');
			for (const { options } of requests) {
				expect(options).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store' });
				expect(Object.keys(options.headers).sort()).toEqual(['Accept', 'Cache-Control']);
				expect(options.signal).toBeInstanceOf(AbortSignal);
			}
		}),
		{ numRuns: 400 }
	);
});

test('an endless reply is cut off and its stream closed', async () => {
	await fc.assert(
		fc.asyncProperty(shaArb, fc.integer({ min: 1, max: 9000 }), async (sha, size) => {
			let sent = 0;
			const cancel = vi.fn();
			const endless = () => new Response(new ReadableStream({ pull: (controller) => {
				sent += size;
				controller.enqueue(new Uint8Array(size).fill(32));
			}, cancel }, { highWaterMark: 0 }));
			const report = await runPreflight('https://app.example', sha, async () => endless());
			expect(report.ok).toBe(false);
			expect(cancel).toHaveBeenCalledTimes(2);
			expect(sent).toBeLessThanOrEqual(2 * (LIMIT + size));
		}),
		{ numRuns: 100 }
	);
});

const badArgumentsArb = fc.oneof(
	fc.tuple(
		fc.oneof(
			originArb.chain((origin) => fc.constantFrom(origin.replace('https', 'http'), `${origin}/${CANARY}`, `${origin}/?key=${CANARY}`, `${origin}#${CANARY}`, origin.replace('//', `//${CANARY}@`), origin.replace('//', `//:${CANARY}@`))),
			fc.constantFrom('', 'app.example', '//app.example', 'file:///')
		),
		shaArb
	),
	fc.tuple(originArb, fc.oneof(fc.stringMatching(/^[a-f0-9]{0,39}$/), shaArb.map((sha) => `${sha}0`), shaArb.map((sha) => `${sha.slice(1)}${CANARY[2]}`)))
);

test('an address that is not a plain https origin and an incomplete commit are refused before anything is sent', async () => {
	await fc.assert(
		fc.asyncProperty(badArgumentsArb, async ([origin, sha]) => {
			const fetch = vi.fn();
			// The error says which of the two is wrong.
			await expect(runPreflight(origin, sha, fetch)).rejects.toThrow(/^[a-f0-9]{40}$/.test(sha) ? /origin/ : /commit/);
			expect(fetch).not.toHaveBeenCalled();
		}),
		{ numRuns: 200 }
	);
});

test('the command ends with a failure and keeps what it was given to itself when the arguments are wrong', async () => {
	await fc.assert(
		fc.asyncProperty(fc.oneof(badArgumentsArb, fc.array(fc.constant(`https://${CANARY}.example`), { maxLength: 4 }).filter((args) => args.length !== 2)), async (args) => {
			const result = await runScript('public-launch-preflight', { args });
			expect(result.code).toBe(2);
			expect(result.stdout).toBe('');
			expect(result.stderr.trim()).not.toBe('');
			expect(result.output).not.toContain(CANARY);
		}),
		{ numRuns: 100 }
	);
});
