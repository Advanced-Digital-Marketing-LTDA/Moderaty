import fc from 'fast-check';
import { expect, test } from 'vitest';
import { replyCheckShortfall, replyCheckStatus, type ReplyCheckChannel, type ReplyPause } from './replyCheckStatus';
import { isoTimestampArb, toIso } from './server/testarbitraries';

const SIX_HOURS = 6 * 60 * 60 * 1000;
const PAUSE: ReplyPause = 'paused-quota-today';

const shortfallArb = fc.option(fc.nat(), { nil: null });
const pauseArb = fc.constantFrom(undefined, null, PAUSE);
/** A distance in time, often right beside the six-hour limit. */
const gapArb = fc.oneof(fc.integer({ min: 0, max: 20 * SIX_HOURS }), fc.integer({ min: SIX_HOURS - 2, max: SIX_HOURS + 2 }), fc.constantFrom(0, 1));
const after = (iso: string, ms: number) => toIso(Date.parse(iso) + ms);

/** A channel that turned replies on, with no pass under way. */
const enabled = (since: string, rest: Partial<ReplyCheckChannel> = {}): ReplyCheckChannel => ({
	moderateRepliesSince: since,
	replySweepBoundary: null,
	replySweepLastAt: null,
	replySweepShortfall: null,
	...rest
});

test('a pass under way is in progress for its first six hours and stale after that, or when nobody knows when it started', () => {
	fc.assert(
		fc.property(isoTimestampArb, isoTimestampArb, isoTimestampArb, gapArb, shortfallArb, (since, replySweepBoundary, started, gap, replySweepShortfall) => {
			const row = enabled(since, { replySweepBoundary, replySweepShortfall });
			expect(replyCheckStatus({ ...row, replySweepLastAt: started }, after(started, gap))).toBe(gap > SIX_HOURS ? 'stale' : 'in-progress');
			expect(replyCheckStatus(row, after(started, gap))).toBe('stale');
		})
	);
});

test('with no pass under way, a check counts only when it is later than turning replies on, however long ago that was', () => {
	fc.assert(
		fc.property(isoTimestampArb, gapArb, gapArb, fc.boolean(), (since, gap, wait, recorded) => {
			const replySweepLastAt = recorded ? after(since, gap) : null;
			expect(replyCheckStatus(enabled(since, { replySweepLastAt }), after(since, gap + wait))).toBe(recorded && gap > 0 ? 'last-check' : 'first-check-pending');
		})
	);
});

test('off wins over everything, and a pause wins over every check', () => {
	const instantArb = fc.option(isoTimestampArb, { nil: null });
	fc.assert(
		fc.property(isoTimestampArb, instantArb, instantArb, shortfallArb, isoTimestampArb, pauseArb, (since, replySweepBoundary, replySweepLastAt, replySweepShortfall, now, pause) => {
			const row = enabled(since, { replySweepBoundary, replySweepLastAt, replySweepShortfall });
			expect(replyCheckStatus({ ...row, moderateRepliesSince: null }, now, pause)).toBe('off');
			expect(replyCheckStatus(row, now, pause)).toBe(pause ?? replyCheckStatus(row, now));
		})
	);
});

test('a row without the reply columns reads the same as one where they were never set', () => {
	fc.assert(
		fc.property(isoTimestampArb, isoTimestampArb, pauseArb, fc.subarray(['moderateRepliesSince', 'replySweepBoundary', 'replySweepLastAt'] as const), (at, now, pause, missing) => {
			const all = { moderateRepliesSince: at, replySweepBoundary: at, replySweepLastAt: at, replySweepShortfall: null };
			const unset = { ...all, ...Object.fromEntries(missing.map((key) => [key, null])) };
			const absent = Object.fromEntries(Object.entries(all).filter(([key]) => !missing.some((name) => name === key)));
			expect(replyCheckStatus(absent as unknown as ReplyCheckChannel, now, pause)).toBe(replyCheckStatus(unset, now, pause));
		})
	);
});

test('a time that cannot be read is an error that shows it, never a guess', () => {
	fc.assert(
		fc.property(isoTimestampArb, fc.stringMatching(/^[g-z]{3,12}$/).filter((text) => Number.isNaN(Date.parse(text))), fc.constantFrom('since', 'lastAt', 'started', 'now'), (at, bad, where) => {
			const row = enabled(where === 'since' ? bad : at, {
				replySweepBoundary: where === 'started' || where === 'now' ? at : null,
				replySweepLastAt: where === 'lastAt' || where === 'started' ? bad : at
			});
			expect(() => replyCheckStatus(row, where === 'now' ? bad : at)).toThrow(bad);
		})
	);
});

test('the replies a pass could not cover are shown as counted, and none when nothing was counted', () => {
	fc.assert(
		fc.property(shortfallArb, (replySweepShortfall) => {
			expect(replyCheckShortfall({ replySweepShortfall })).toBe(replySweepShortfall === null ? 0 : replySweepShortfall);
		})
	);
});
