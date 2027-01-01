import fc from 'fast-check';
import { expect, test } from 'vitest';

import { HISTORY_MONTH_PRESETS } from '$lib/historyWindow';
import { isoTimestampArb, toIso } from '$lib/server/testarbitraries';
import { historyMonthsForPreview, previewReachesBeforeConnect } from './dryRunPreview';

test('a preview reaches before connect exactly when its window opens earlier than the connection', () => {
	fc.assert(
		fc.property(isoTimestampArb, fc.oneof(fc.constant(0), fc.integer({ min: -1000, max: 1000 }), fc.integer({ min: -1e11, max: 1e11 })), (connected, offset) => {
			expect(previewReachesBeforeConnect(toIso(Date.parse(connected) + offset), connected)).toBe(offset < 0);
		})
	);
});

test('a preview with an unknown window or connect time never claims older comments', () => {
	const missing = fc.constantFrom(null, undefined, '');
	fc.assert(
		fc.property(fc.oneof(fc.tuple(missing, isoTimestampArb), fc.tuple(isoTimestampArb, missing), fc.tuple(missing, missing)), ([boundary, connected]) => {
			expect(previewReachesBeforeConnect(boundary, connected)).toBe(false);
		})
	);
});

test('a preview preselects its own history window, and an all-time preview the longest one', () => {
	fc.assert(
		fc.property(fc.constantFrom(...HISTORY_MONTH_PRESETS), (months) => {
			expect(historyMonthsForPreview(months)).toBe(months);
			expect(historyMonthsForPreview('all')).toBeGreaterThanOrEqual(months);
		})
	);
});
