import fc from 'fast-check';
import { expect, test } from 'vitest';
import '$lib/server/testarbitraries';

import { HttpTransportError } from '$lib/server/http';
import { QUOTA_REASONS } from '$lib/server/quota';
import { YoutubeWriteRefusedError } from '$lib/server/youtube';
import { isParkableWriteFailure, writeFailureReason } from './reply-write-failure';

/** Statuses a later run can clear: an expired or throttled credential. */
const RUN_LEVEL = [401, 429];
const statusArb = fc.oneof(fc.constantFrom(...RUN_LEVEL), fc.integer({ min: 100, max: 599 }));
const codeArb = fc.stringMatching(/^[A-Za-z0-9_]{1,64}$/).filter((code) => QUOTA_REASONS.every((reason) => !code.includes(reason)));
/** Response text that must never reach the audit log. */
const secretArb = fc.stringMatching(/^SECRET-[a-z]{4,12}$/);
const failureArb = fc.record({
	refused: fc.boolean(),
	status: fc.option(statusArb, { nil: undefined }),
	code: fc.option(codeArb, { nil: undefined }),
	quota: fc.option(fc.constantFrom(...QUOTA_REASONS), { nil: undefined })
});

function errorFor({ refused, status, code, quota }: typeof failureArb extends fc.Arbitrary<infer T> ? T : never, secret: string): Error {
	const body = `{"message":"${secret} ${quota ?? ''}"${code === undefined ? '' : `,"reason":"${code}"`}}`;
	const message = `setModerationStatus ${status === undefined ? 'broke' : `failed: ${status}`} ${body}`;
	return refused ? new YoutubeWriteRefusedError(message) : new Error(message);
}

test('only a refusal or HTTP failure that no later run can clear parks a reply, and its reason names the outcome without the response', () => {
	fc.assert(
		fc.property(failureArb, fc.constantFrom('hold', 'reject', 'ban', 'delete'), secretArb, secretArb, (failure, verb, secret, other) => {
			const error = errorFor(failure, secret);
			const known = failure.status !== undefined || failure.refused;
			const runLevel = failure.quota !== undefined || RUN_LEVEL.includes(failure.status ?? 0);
			expect(isParkableWriteFailure(error)).toBe(known && !runLevel);
			const reason = writeFailureReason(verb, error);
			const verdict = failure.refused ? 'refused by YouTube' : 'failed at YouTube';
			const detail = failure.status === undefined ? 'no HTTP status' : `${failure.status} ${failure.code ?? 'no reason code'}`;
			expect(reason).toBe(`reply ${verb} ${verdict}: ${detail}`);
			expect(writeFailureReason(verb, errorFor(failure, other))).toBe(reason);
		}),
		{ numRuns: 300 }
	);
});

test('a transport failure always parks, and anything that is not an error never does', () => {
	fc.assert(
		fc.property(fc.string().map((text) => text.replaceAll('failed: ', 'failed ')), fc.anything(), fc.constantFrom('hold', 'delete'), (message, thrown, verb) => {
			const transport = new HttpTransportError(message);
			expect(isParkableWriteFailure(transport)).toBe(true);
			expect(writeFailureReason(verb, transport)).toBe(`reply ${verb} failed at YouTube: no HTTP status`);
			expect(thrown).not.toBeInstanceOf(Error);
			expect(isParkableWriteFailure(thrown)).toBe(false);
		})
	);
});
