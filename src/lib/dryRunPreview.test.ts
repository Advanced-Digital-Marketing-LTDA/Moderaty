import { expect, test } from 'vitest';

import { historyMonthsForPreview, previewReachesBeforeConnect } from './dryRunPreview';

const CONNECTED = '2026-12-01T12:00:00.000Z';

test('a preview window starting before the connect time reaches before connect', () => {
	expect(previewReachesBeforeConnect('2026-09-01T00:00:00.000Z', CONNECTED)).toBe(true);
	expect(previewReachesBeforeConnect('1970-01-01T00:00:00.000Z', CONNECTED)).toBe(true);
	expect(previewReachesBeforeConnect('2026-12-01T11:59:59.999Z', CONNECTED)).toBe(true);
});

test('a preview window starting at or after the connect time does not', () => {
	expect(previewReachesBeforeConnect(CONNECTED, CONNECTED)).toBe(false);
	expect(previewReachesBeforeConnect('2026-12-01T12:00:00.001Z', CONNECTED)).toBe(false);
});

test('a missing boundary or connect time never claims older comments', () => {
	expect(previewReachesBeforeConnect(null, CONNECTED)).toBe(false);
	expect(previewReachesBeforeConnect(undefined, CONNECTED)).toBe(false);
	expect(previewReachesBeforeConnect('2026-09-01T00:00:00.000Z', null)).toBe(false);
	expect(previewReachesBeforeConnect('2026-09-01T00:00:00.000Z', undefined)).toBe(false);
});

test.each([1, 3, 6, 12, 24] as const)('a %i-month preview preselects the same history window', (months) => {
	expect(historyMonthsForPreview(months)).toBe(months);
});

test('an all-time preview preselects the longest history window', () => {
	expect(historyMonthsForPreview('all')).toBe(24);
});
