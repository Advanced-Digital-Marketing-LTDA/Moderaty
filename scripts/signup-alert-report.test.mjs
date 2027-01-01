import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeCronFailure } from './lib/cron-diagnostics.mjs';
import { evaluateTick, tickOnce } from './dev-cron.mjs';

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const PRIVATE = 'private-detail';

/** Channels that only their owners can fix: on their own they never alert the operator. */
const ownerResultsArb = fc.array(fc.constantFrom('credits', 'token'), { maxLength: 3 }).map((errors) => Object.fromEntries(errors.map((error, i) => [`channel-${i}`, { error }])));
/** What went wrong, and which part of the app it points to. */
const causeArb = fc.constantFrom(['EAI_AGAIN', 'mail'], ['ECONNRESET', 'mail'], ['ETIMEDOUT', 'mail'], ['SQLITE_BUSY', 'database']);
const replyArb = fc.record({ status: fc.constantFrom(200, 500), results: ownerResultsArb });

async function tick(status, payload) {
	vi.stubEnv('CRON_SECRET', 'test-secret');
	return tickOnce(async () => new Response(JSON.stringify(payload), { status })).then(() => '', (error) => error.message);
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe('a sign-up alert that could not be sent', () => {
	it('is named, with its cause, when the whole sweep failed', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		await fc.assert(
			fc.asyncProperty(replyArb, causeArb, async ({ status, results }, [code, service]) => {
				const failure = describeCronFailure(Object.assign(new Error(PRIVATE), { code }), 'signup alert send', RUN_ID);
				expect(failure).toMatchObject({ sweep: 'signupAlertSweepError', code });
				expect(failure.operation).not.toBe('cron_request');
				const alert = await tick(status, { ok: false, results, cronRunId: RUN_ID, signupAlertSweepError: PRIVATE, failureDiagnostics: [failure] });
				for (const said of ['signupAlertSweepError', code, `operation=${failure.operation}`, `service=${service}`]) expect(alert).toContain(said);
				expect(alert).not.toContain(PRIVATE);
			})
		);
	});

	it('is counted when single alerts failed', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		await fc.assert(
			fc.asyncProperty(replyArb, fc.integer({ min: 1, max: 999 }), async ({ status, results }, count) => {
				expect(await tick(status, { ok: false, results, signupAlertErrors: count })).toContain(`signupAlertErrors: ${count} `);
			})
		);
	});

	it('says nothing when no alert failed', () => {
		fc.assert(
			fc.property(replyArb, fc.constantFrom(0, null, undefined), fc.constantFrom(null, false, undefined), ({ status, results }, signupAlertErrors, signupAlertSweepError) => {
				expect(evaluateTick(status < 400, { ok: true, results, signupAlertErrors, signupAlertSweepError }).problems).toEqual([]);
			})
		);
	});
});
