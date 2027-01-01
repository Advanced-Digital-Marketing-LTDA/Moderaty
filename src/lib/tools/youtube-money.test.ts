import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import {
	CalcInputError,
	MAX_MONTHLY_USD,
	MAX_MONTHLY_VIEWS,
	MAX_RPM_USD,
	RPM_DECIMALS,
	UNEXPECTED_ERROR_MESSAGE,
	calculate,
	cpmToLongFormRpm,
	guardUnexpected,
	parseRequiredNumber,
	runCalculator,
	runNiche,
	type CalculatorForm,
	type StreamInput
} from './youtube-money';

/** The share of ad revenue a creator keeps on long-form (support.google.com/youtube/answer/72902). */
const CREATOR_SHARE = 0.55;

type Limits = { max: number; whole?: boolean; decimals?: number };

const padding = fc.constantFrom('', ' ', '  ', '\t');
const NOT_PLAIN = ['', '   ', '-1', '+1', 'abc', 'Infinity', 'NaN', '1e3', '0x10', '1,000', '1.', '.5', '1.2.3', '5 0', '$5'];

/** What a visitor may type into a field with these limits: a plain number around its edges, or something else. */
function typed(limits: Limits) {
	const whole = fc.oneof(fc.integer({ min: 0, max: limits.max }), fc.constantFrom(0, 1, limits.max - 1, limits.max, limits.max + 1));
	const places = fc.oneof(fc.constant(0), fc.integer({ min: 1, max: (limits.decimals ?? 3) + 2 }));
	const plain = fc
		.tuple(whole, places, fc.integer({ min: 0, max: 999_999_999 }))
		.map(([units, count, digits]) => (count === 0 ? String(units) : `${units}.${String(digits).padStart(count, '0').slice(-count)}`));
	return fc.tuple(padding, fc.oneof({ arbitrary: plain, weight: 6 }, { arbitrary: fc.constantFrom(...NOT_PLAIN), weight: 1 }), padding).map((parts) => parts.join(''));
}

/** The number a field holds, or null when the visitor has to be told to fix it. */
function accepted(raw: string, limits: Limits): number | null {
	const text = raw.trim();
	if (!/^\d+(\.\d+)?$/.test(text)) return null;
	const value = Number(text);
	const places = (text.split('.')[1] ?? '').length;
	const fits = value > 0 && value <= limits.max && (!limits.whole || Number.isInteger(value)) && places <= (limits.decimals ?? Infinity);
	return fits ? value : null;
}

const VIEWS: Limits = { max: MAX_MONTHLY_VIEWS, whole: true };
const RPM: Limits = { max: MAX_RPM_USD, decimals: RPM_DECIMALS };
const GOAL: Limits = { max: MAX_MONTHLY_USD, decimals: 2 };
const SHARE: Limits = { max: 100 };

test('a typed field is read as exactly the number inside its limits, and refused by name otherwise', () => {
	for (const limits of [VIEWS, RPM, GOAL, SHARE]) {
		fc.assert(
			fc.property(typed(limits), (raw) => {
				const expected = accepted(raw, limits);
				const parse = () => parseRequiredNumber(raw, 'This field', limits);
				if (expected === null) {
					expect(parse).toThrow(CalcInputError);
					expect(parse).toThrow('This field');
				} else expect(parse()).toBe(expected);
			}),
			{ numRuns: 300 }
		);
	}
});

const stream: fc.Arbitrary<StreamInput> = fc.record({
	label: fc.constantFrom<StreamInput['label']>('Long-form', 'Shorts'),
	views: fc.integer({ min: 1, max: MAX_MONTHLY_VIEWS }),
	rpm: fc.integer({ min: 1, max: MAX_RPM_USD * 1000 }).map((n) => n / 1000)
});
const streams = fc.array(stream, { minLength: 1, maxLength: 2 });
const goal = fc.option(fc.oneof(fc.constantFrom(1e-10, 0.01), fc.integer({ min: 1, max: MAX_MONTHLY_USD * 100 }).map((n) => n / 100)), { nil: null });

/** Equal up to floating point noise, at any size. */
const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(Math.abs(expected) * 1e-9);

test('every figure follows from views times RPM per thousand, and the goal needs the fewest whole views that reach it', () => {
	fc.assert(
		fc.property(streams, goal, (list, target) => {
			const monthly = list.reduce((sum, s) => sum + (s.views * s.rpm) / 1000, 0);
			const views = list.reduce((sum, s) => sum + s.views, 0);
			const perView = monthly / views;
			const needed = target === null ? null : target / perView;
			// Right on the calculator's view limit, rounding alone decides; the exact-answer test covers that edge.
			const onLimit = needed !== null && Math.abs(needed - MAX_MONTHLY_VIEWS) <= 1;
			if (needed !== null && needed > MAX_MONTHLY_VIEWS && !onLimit) {
				expect(() => calculate(list, target)).toThrow(CalcInputError);
			} else if (!onLimit) {
				const out = calculate(list, target);
				near(out.monthlyUsd, monthly);
				near(out.yearlyUsd, monthly * 12);
				near(out.dailyUsd, monthly / 30);
				near(out.halfRpmMonthlyUsd, monthly / 2);
				near(out.doubleRpmMonthlyUsd, monthly * 2);
				near(out.blendedRpm, perView * 1000);
				near(out.perMillionUsd, perView * 1_000_000);
				expect(out.totalViews).toBe(views);
				if (needed === null) expect(out.viewsNeeded).toBeNull();
				else {
					expect(Number.isInteger(out.viewsNeeded)).toBe(true);
					expect(out.viewsNeeded).toBeGreaterThanOrEqual(Math.max(1, needed * (1 - 1e-12)));
					expect(out.viewsNeeded! - 1).toBeLessThan(needed);
				}
			}
		}),
		{ numRuns: 500 }
	);
});

test('a goal that is exactly some number of views needs that many, up to the view limit and no further', () => {
	const answer = fc.oneof(fc.integer({ min: 1, max: MAX_MONTHLY_VIEWS }), fc.constantFrom(1, MAX_MONTHLY_VIEWS, MAX_MONTHLY_VIEWS + 1));
	fc.assert(
		fc.property(answer, stream, (views, one) => {
			const run = () => calculate([one], (views * one.rpm) / 1000);
			if (views > MAX_MONTHLY_VIEWS) expect(run).toThrow(CalcInputError);
			else expect(run().viewsNeeded).toBe(views);
		}),
		{ numRuns: 500 }
	);
	// An RPM so small that no number of views would do is an error too, not Infinity.
	expect(() => calculate([{ label: 'Shorts', views: 1000, rpm: 1e-308 }], 1)).toThrow(CalcInputError);
});

test('figures are never made up: no content rows, or a goal that is not above zero, is an error', () => {
	fc.assert(
		fc.property(streams, fc.oneof(fc.double({ max: 0, noNaN: true }), fc.constant(NaN)), goal, (list, bad, fine) => {
			expect(() => calculate(list, bad)).toThrow(CalcInputError);
			expect(() => calculate([], fine)).toThrow(CalcInputError);
		})
	);
});

test('a niche RPM is the CPM times the monetized share times what the creator keeps', () => {
	const cpm = fc.integer({ min: 1, max: 100 });
	fc.assert(
		fc.property(typed(SHARE), cpm, cpm, (raw, low, high) => {
			const share = accepted(raw, SHARE);
			const run = runNiche(raw, low, high);
			if (share === null) {
				expect(run).toEqual({ ok: false, error: expect.stringContaining('monetized') });
			} else {
				expect(run.ok).toBe(true);
				if (!run.ok) throw new Error(run.error);
				near(run.rpmLow, (low * share * CREATOR_SHARE) / 100);
				near(run.rpmHigh, (high * share * CREATOR_SHARE) / 100);
				near(cpmToLongFormRpm(low, share), run.rpmLow);
			}
		})
	);
});

/** A field a visitor filled in properly more often than not. */
const field = (limits: Limits, fine: fc.Arbitrary<string>) => fc.oneof({ arbitrary: fine, weight: 4 }, { arbitrary: typed(limits), weight: 1 });
const form: fc.Arbitrary<CalculatorForm> = fc.record({
	contentType: fc.constantFrom<CalculatorForm['contentType']>('long-form', 'shorts', 'both'),
	longFormViews: field(VIEWS, fc.integer({ min: 1, max: 10_000_000 }).map(String)),
	longFormRpm: field(RPM, fc.integer({ min: 1, max: 30 }).map(String)),
	shortsViews: field(VIEWS, fc.integer({ min: 1, max: 10_000_000 }).map(String)),
	shortsRpm: field(RPM, fc.integer({ min: 1, max: 99 }).map((n) => `0.${n}`)),
	goalUsd: fc.oneof(fc.constantFrom('', '  '), field(GOAL, fc.integer({ min: 1, max: 100_000 }).map(String)))
});

test('the calculator reads only the chosen content types, names the first field it cannot use, and never fills one in', () => {
	fc.assert(
		fc.property(form, (input) => {
			const rows: [StreamInput['label'], string, string][] = [];
			if (input.contentType !== 'shorts') rows.push(['Long-form', input.longFormViews, input.longFormRpm]);
			if (input.contentType !== 'long-form') rows.push(['Shorts', input.shortsViews, input.shortsRpm]);
			const fields: [string, string, Limits][] = rows.flatMap(([label, views, rpm]) => [
				[`${label} monthly views`, views, VIEWS],
				[`${label} RPM`, rpm, RPM]
			]);
			if (input.goalUsd.trim() !== '') fields.push(['Monthly income goal', input.goalUsd, GOAL]);
			const bad = fields.find(([, raw, limits]) => accepted(raw, limits) === null);
			const run = runCalculator(input);
			if (bad) {
				expect(run).toEqual({ ok: false, error: expect.stringContaining(bad[0]) });
			} else {
				const read = rows.map(([label, views, rpm]) => ({ label, views: Number(views), rpm: Number(rpm) }));
				const target = input.goalUsd.trim() === '' ? null : Number(input.goalUsd);
				let outputs: ReturnType<typeof calculate> | undefined;
				try {
					outputs = calculate(read, target);
				} catch (error) {
					expect(error).toBeInstanceOf(CalcInputError);
				}
				if (outputs === undefined) expect(run.ok).toBe(false);
				else expect(run).toEqual({ ok: true, streams: read, outputs, goalUsd: target });
			}
		}),
		{ numRuns: 500 }
	);
});

test('an unexpected failure is reported once and shown as a generic message; a result passes through unreported', () => {
	fc.assert(
		fc.property(fc.oneof(fc.string({ minLength: 1 }).map((text) => new TypeError(text)), fc.anything()), fc.anything(), (thrown, value) => {
			const reported: unknown[] = [];
			const report = (error: unknown) => reported.push(error);
			const failed = guardUnexpected(() => {
				throw thrown;
			}, report);
			expect(failed).toStrictEqual({ ok: false, error: UNEXPECTED_ERROR_MESSAGE });
			expect(reported).toHaveLength(1);
			expect(reported[0]).toBe(thrown);
			const result = { ok: true, value };
			expect(guardUnexpected(() => result, report)).toBe(result);
			expect(reported).toHaveLength(1);
		})
	);
});

test("a bug inside the calculator is not passed off as the visitor's mistake", () => {
	fc.assert(
		fc.property(fc.string(), (message) => {
			const bug = new TypeError(message);
			const explode = () => {
				throw bug;
			};
			const form: CalculatorForm = { contentType: 'long-form', longFormViews: '', longFormRpm: '', shortsViews: '', shortsRpm: '', goalUsd: '' };
			const broken = Object.defineProperty(form, 'longFormViews', { get: explode });
			expect(() => runCalculator(broken)).toThrow(bug);
			expect(() => runNiche(Object.assign('', { trim: explode }), 1, 2)).toThrow(bug);
		})
	);
});
