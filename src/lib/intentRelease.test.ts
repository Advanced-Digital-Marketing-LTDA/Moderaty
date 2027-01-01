// intentRelease bounds every optimistic-submit mask (SensitivitySwitch's
// `dirty`, the channel page's protection overrides): the echo release is the
// normal path, but a concurrent write can mean no echo ever lands — these
// pin the timer semantics both components rely on (codex, PR #147).

import * as fc from 'fast-check';
import { expect, test, vi } from 'vitest';

import { INTENT_RELEASE_MS, armIntentRelease } from './intentRelease';

test('the release fires once, when the bound elapses, unless it was cancelled first', () => {
	const moment = fc.oneof(fc.integer({ min: 0, max: INTENT_RELEASE_MS * 2 }), fc.constantFrom(INTENT_RELEASE_MS - 1, INTENT_RELEASE_MS));
	fc.assert(
		fc.property(moment, fc.option(moment, { nil: undefined }), (waited, cancelledAt) => {
			vi.useFakeTimers();
			try {
				const release = vi.fn();
				const cancel = armIntentRelease(release);
				const cancelled = cancelledAt !== undefined && cancelledAt < waited;
				if (cancelled) {
					vi.advanceTimersByTime(cancelledAt);
					cancel();
					cancel();
					vi.advanceTimersByTime(waited - cancelledAt);
				} else {
					vi.advanceTimersByTime(waited);
				}
				const due = waited >= INTENT_RELEASE_MS && !(cancelled && cancelledAt < INTENT_RELEASE_MS);
				expect(release).toHaveBeenCalledTimes(due ? 1 : 0);
			} finally {
				vi.useRealTimers();
			}
		})
	);
});

test('the bound outlives at least one auto-refresh cycle', () => {
	// autoRefresh invalidates every 15s — a bound shorter than that could drop
	// the mask before the echo had any chance to land.
	const REFRESH_MS = 15_000;
	const echo = fc.oneof(fc.integer({ min: 0, max: REFRESH_MS }), fc.constant(REFRESH_MS));
	fc.assert(
		fc.property(echo, (landsAt) => {
			vi.useFakeTimers();
			try {
				const release = vi.fn();
				const cancel = armIntentRelease(release);
				vi.advanceTimersByTime(landsAt);
				expect(release).not.toHaveBeenCalled();
				cancel();
			} finally {
				vi.useRealTimers();
			}
		})
	);
});
