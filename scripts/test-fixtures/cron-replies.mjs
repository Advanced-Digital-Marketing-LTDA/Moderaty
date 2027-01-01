// Test-only: replies the cron endpoint can give, each with the verdict that
// every scheduler must reach. Shared by the local driver and the Netlify one.
import fc from 'fast-check';
import { expect } from 'vitest';

// 'test-secret' is a synthetic credential fixture — maintainer-approved
// documented exception per AGENTS.md (approved 2026-07-30, PR #13 review).
export const SECRET = 'test-secret';
const PRIVATE = [SECRET, 'private-channel'];
export const RUN_ID = '11111111-1111-4111-8111-111111111111';

const SWEEPS = [
	'sweepError', 'handleSweepError', 'autoTopupSweepError', 'stripeDeletionSweepError', 'stripeScrubSweepError', 'googleRevocationSweepError',
	'pendingReversalSweepError', 'zeroCreditSweepError', 'contactNotificationSweepError', 'welcomeEmailSweepError', 'signupAlertSweepError', 'feedbackPreviewSweepError', 'complimentaryAccessError'
];
const JOBS = ['dryRunWindow', 'digest', 'feedbackPreview'];
const COUNTERS = ['zeroCreditItemErrors', 'contactNotificationErrors', 'welcomeEmailErrors', 'welcomeEmailEnrollmentErrors', 'welcomeEmailAmbiguous', 'signupAlertErrors'];
const channelId = (key) => `private-channel-${key}`;

/** Something only the operator can fix: where it stands in the reply, and what the alert must say. */
const codeArb = fc.option(fc.constantFrom('EAI_AGAIN', 'SQLITE_BUSY', 'ECONNRESET'));
/** What a sweep knows about its failure: each part is there or not on its own, and each one there must reach the alert. */
const detailArb = fc.record({
	code: codeArb, httpStatus: fc.option(fc.integer({ min: 400, max: 599 })), provider: fc.option(fc.constantFrom('stripe', 'google', 'proton')), service: fc.option(fc.constantFrom('mail', 'youtube')),
	causes: fc.array(fc.record({ code: codeArb, name: fc.constantFrom('TypeError', 'LibsqlError', SECRET) }), { maxLength: 3, size: 'max' })
});
const detailWords = ({ causes, ...parts }) => [
	...Object.entries(parts).filter(([, value]) => value !== null).map(([name, value]) => `${name}=${value}`),
	...(causes.length > 0 ? [`causes=${causes.map(({ code, name }) => code ?? (name === SECRET ? 'unknown' : name)).join('>')}`] : [])
];
const sweepProblem = fc.record({ sweep: fc.constantFrom(...SWEEPS), value: fc.constantFrom(SECRET, true), detail: fc.option(detailArb) })
	.map(({ sweep, value, detail }) => ({ key: sweep, fields: { [sweep]: value }, diagnostics: detail ? [{ sweep, ...detail, category: 'unknown', message: SECRET }] : [], says: detail ? [`${sweep}: `, ...detailWords(detail)] : [`${sweep}: failure`] }));
const jobProblem = fc.constantFrom(...JOBS).map((job) => ({ key: job, fields: { [job]: { error: SECRET } }, says: [`${job}: failure`] }));
const counterProblem = fc.record({ counter: fc.constantFrom(...COUNTERS), count: fc.integer({ min: 1, max: 999 }) })
	.map(({ counter, count }) => ({ key: counter, fields: { [counter]: count }, says: [counter === 'welcomeEmailAmbiguous' ? `${counter}: reconciliation` : `${counter}: ${count} `] }));
const budgetProblem = fc.constant({ key: 'budget', fields: { budgetExhausted: true }, says: ['run budget'] });
const bookkeepingProblem = fc.constantFrom([[], ['run-health']], [['lease_release'], ['lease release']], [['run_health_write'], ['run-health']], [['lease_release', 'run_health_write'], ['lease release', 'run-health']])
	.map(([operations, says]) => ({ key: 'bookkeeping', fields: { bookkeepingError: true }, diagnostics: operations.map((operation) => ({ sweep: 'bookkeepingError', operation })), says: says.map((name) => new RegExp(`${name} (bookkeeping write )?failed`)) }));
const channelProblem = fc.record({ key: fc.nat({ max: 99 }), error: fc.constantFrom('quota', 'scoring', 'timeout', 'error', SECRET) })
	.map(({ key, error }) => ({ key: 'channel', result: { [channelId(key)]: { error } }, says: [`channel run failed: ${error === SECRET ? 'error' : error}`] }));
const partialProblem = fc.record({ key: fc.nat({ max: 99 }), stoppedReason: fc.constantFrom('deadline', undefined) })
	.map(({ key, stoppedReason }) => ({ key: 'channel', result: { [channelId(key)]: { fetched: 2, partial: true, stoppedReason } }, says: ['timed out'] }));
const replyProblem = fc.record({ key: fc.nat({ max: 99 }), detail: fc.constantFrom('unknown service=youtube', 'timeout service=youtube') })
	.map(({ key, detail }) => ({ key: 'channel', result: { [channelId(key)]: { fetched: 0, replySweepError: detail } }, says: [`reply recheck failed: ${detail}`] }));
const problemArb = fc.oneof({ weight: 3, arbitrary: sweepProblem }, jobProblem, { weight: 2, arbitrary: counterProblem }, budgetProblem, bookkeepingProblem, channelProblem, partialProblem, replyProblem);
const problemsArb = (minLength) => fc.uniqueArray(problemArb, { minLength, maxLength: 4, selector: ({ key }) => key });

/** What a good run reports beside its results, and what stays the channel owner's own business. */
const quietFieldsArb = fc.record({
	...Object.fromEntries(SWEEPS.map((sweep) => [sweep, fc.constantFrom(null, false, '')])),
	...Object.fromEntries(COUNTERS.map((counter) => [counter, fc.constantFrom(0, null)])),
	dryRunWindow: fc.constantFrom(null, { fetched: 5, windowComplete: true }), digest: fc.constant({ generated: true }), feedbackPreview: fc.constant({ status: 'complete' }),
	budgetExhausted: fc.constant(false), bookkeepingError: fc.constant(false), consentEmailsNulled: fc.nat(), note: fc.constant(SECRET)
}, { requiredKeys: [] });
const quietResultsArb = fc.dictionary(fc.nat({ max: 99 }).map((key) => channelId(key + 100)), fc.constantFrom({ fetched: 3 }, { fetched: 2, outOfCredits: true }, { partial: true, stoppedReason: 'deactivated' }, null), { maxKeys: 2 });
const ownerErrorsArb = fc.dictionary(fc.nat({ max: 99 }).map((key) => channelId(key + 200)), fc.constantFrom({ error: 'credits' }, { error: 'token' }), { minKeys: 1, maxKeys: 3 });

const okStatusArb = fc.constantFrom(200, 201);
const failedStatusArb = fc.constantFrom(400, 404, 500, 502, 503);
const runIdArb = fc.constantFrom({}, { cronRunId: RUN_ID });

/** A recovery that went wrong without failing the tick: nothing to alert on, but the log must keep it. */
const recoveryArb = fc.option(fc.integer({ min: 400, max: 599 }), { nil: undefined }).map((httpStatus) =>
	httpStatus === undefined ? { fields: {}, logs: [] } : {
		fields: { failureDiagnostics: [{ sweep: 'autoTopupSweepError', operation: 'auto_topup.paused_recovery', category: 'http', httpStatus, provider: 'stripe', service: 'payments', message: SECRET }] },
		logs: [`httpStatus=${httpStatus}`, 'operation=auto_topup.paused_recovery']
	});

/** A healthy tick, whatever the channel owners still have to do. */
const healthyArb = fc.record({ status: okStatusArb, quiet: quietFieldsArb, results: fc.oneof(quietResultsArb, ownerErrorsArb), id: runIdArb, recovery: recoveryArb })
	.map(({ status, quiet, results, id, recovery }) => ({ verdict: 'healthy', status, payload: { ...quiet, ...id, ...recovery.fields, ok: true, results }, says: [], logs: recovery.logs }));
/** A failed run that only the channel owner can fix, so it must not alert the operator. */
const ownerArb = fc.record({ status: failedStatusArb, quiet: quietFieldsArb, results: ownerErrorsArb, id: runIdArb, recovery: recoveryArb })
	.map(({ status, quiet, results, id, recovery }) => ({ verdict: 'owner', status, payload: { ...quiet, ...id, ...recovery.fields, ok: false, results }, says: [], logs: recovery.logs }));
/** A reply with at least one problem for the operator, among any number of harmless or owner-side things. */
const problemReplyArb = fc.record({ status: fc.oneof(okStatusArb, failedStatusArb), ok: fc.boolean(), quiet: quietFieldsArb, results: fc.oneof(quietResultsArb, ownerErrorsArb), id: runIdArb, problems: problemsArb(1) })
	.map(({ status, ok, quiet, results, id, problems }) => {
		const diagnostics = problems.flatMap((problem) => problem.diagnostics ?? []);
		return {
			verdict: 'problems', status, says: problems.flatMap((problem) => problem.says),
			payload: {
				...quiet, ...id, ok, results: Object.assign({}, results, ...problems.map((problem) => problem.result ?? {})),
				...Object.assign({}, ...problems.map((problem) => problem.fields ?? {})), ...(diagnostics.length > 0 ? { failureDiagnostics: diagnostics } : {})
			}
		};
	});
/** A failure that names no cause still counts. */
const unexplainedArb = fc.record({ status: fc.oneof(okStatusArb, failedStatusArb), quiet: quietFieldsArb, results: quietResultsArb })
	.map(({ status, quiet, results }) => ({ verdict: 'problems', status, payload: { ...quiet, ok: false, results }, says: [status < 400 ? 'ok:false' : 'no safe diagnostic'] }));
/** An answer that does not come from the cron endpoint: a proxy page, or JSON of another shape. */
const foreignArb = fc.record({
	status: fc.oneof(okStatusArb, failedStatusArb),
	body: fc.oneof(
		fc.constantFrom('', '<html>maintenance</html>', `{"ok":true,"results":{}`, SECRET, '{"ok":true}', '{"results":{}}', '{"ok":"yes","results":{}}', '{"ok":true,"results":[]}', '{"ok":true,"results":null}', '{"ok":true,"results":"none"}', '[{"ok":true,"results":{}}]'),
		fc.jsonValue({ maxDepth: 1 }).filter((value) => value === null || typeof value !== 'object').map((value) => JSON.stringify(value))
	)
}).map(({ status, body }) => ({ verdict: 'foreign', status, body, says: [status < 400 ? 'invalid' : String(status)] }));

export const replyArb = fc.oneof(healthyArb, ownerArb, { weight: 4, arbitrary: problemReplyArb }, unexplainedArb, { weight: 2, arbitrary: foreignArb });
export const bodyOf = (reply) => reply.body ?? JSON.stringify(reply.payload);
export const responseTo = (reply) => new Response(bodyOf(reply), { status: reply.status });

/** Nothing a reply holds besides fixed words may reach a log or an alert, and no line of it may split. */
export function expectClean(text) {
	for (const hidden of PRIVATE) expect(text).not.toContain(hidden);
	expect(text).not.toMatch(/[\r\n\u2028\u2029]/);
	expect(text.length).toBeLessThan(6_000);
}

/**
 * Fails unless a scheduler reached the reply's verdict: quiet for a healthy
 * tick, a warning for an owner's business, and an error that names every
 * problem otherwise.
 */
export async function expectVerdict(run, reply, { log, warn }) {
	const outcome = await run().then((value) => ({ value }), (error) => ({ error }));
	const shouldFail = reply.verdict === 'problems' || reply.verdict === 'foreign';
	expect(outcome.error instanceof Error, outcome.error?.message).toBe(shouldFail);
	expect(warn).toHaveBeenCalledTimes(reply.verdict === 'owner' ? 1 : 0);
	expect(log).toHaveBeenCalledTimes(1);
	const lines = [...log.mock.calls, ...warn.mock.calls].map((words) => words.join(' '));
	for (const line of lines) expectClean(line);
	for (const said of reply.logs ?? []) expect(lines[0]).toContain(said);
	const alert = outcome.error?.message ?? '';
	expectClean(alert);
	for (const said of reply.says) {
		expect(alert).toMatch(said instanceof RegExp ? said : new RegExp(said.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
	}
	if (reply.status >= 400 && reply.verdict !== 'healthy') expect(alert + lines.at(-1)).toContain(String(reply.status));
	if (reply.payload?.cronRunId) {
		expect(lines[0]).toContain(RUN_ID);
		if (shouldFail) expect(alert).toContain(`run=${RUN_ID}`);
	}
	return outcome;
}

/** A network failure with its real cause wrapped inside, and the code the alert must name. */
export const networkFailureArb = fc.record({ code: fc.constantFrom('ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN'), depth: fc.integer({ min: 0, max: 3 }) })
	.map(({ code, depth }) => {
		let error = Object.assign(new Error(`https://user:${SECRET}@private-channel.example`), { code, syscall: 'connect' });
		for (let i = 0; i < depth; i++) error = new TypeError(`fetch failed ${SECRET}`, { cause: error });
		return { code, error };
	});

/** A reply whose body breaks off while it is read. */
export const brokenReply = (status, error) => new Response(new ReadableStream({ start: (controller) => controller.error(error) }), { status });
