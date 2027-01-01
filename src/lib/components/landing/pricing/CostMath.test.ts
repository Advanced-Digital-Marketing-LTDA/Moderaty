import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import { compileComponent } from '../../../../../tests/support/compileComponent';
import { withoutHtmlComments } from '../../../../routes/blogs/article-text';
import * as cost from '$lib/landing/cost';
import * as plans from '$lib/landing/plans';
import Reveal from '../Reveal.svelte';

const INPUTS = ['moderationCount', 'digestCount', 'monthOne', 'monthTwo', 'monthThree'] as const;
type Inputs = Record<(typeof INPUTS)[number], number | null | undefined>;

// The five form fields start from values the test holds; everything else is the real component.
const calculator = compileComponent(new URL('./CostMath.svelte', import.meta.url), {
	values: INPUTS,
	modules: {
		'$app/state': { page: { data: { locale: 'en' } } },
		'../Reveal.svelte': { default: Reveal },
		'$lib/landing/cost': cost,
		'$lib/landing/plans': plans
	}
});

function draw(inputs: Inputs) {
	Object.assign(calculator.state, inputs);
	const body = withoutHtmlComments(render(calculator.Component).body);
	const [month, range] = body.split('class="month-inputs');
	return {
		total: /<strong\b[^>]*>(\$[\d,]+\.\d{2}) /.exec(month)?.[1],
		rows: [...month.matchAll(/<dd\b[^>]*>([\s\S]*?)<\/dd>/g)].map((match) => match[1]),
		monthError: month.includes('class="input-error'),
		forecast: /<p class="forecast[^>]*>([\s\S]*?)<\/p>/.exec(range)?.[1],
		rangeError: range.includes('class="input-error')
	};
}

const usd = (value: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
const n = (value: number) => value.toLocaleString('en');

const MAX = cost.MAX_CALCULATOR_COMMENTS;
const valid = fc.oneof(fc.integer({ min: 0, max: 20_000 }), fc.integer({ min: 0, max: MAX }), fc.constantFrom(0, 900, 901, MAX));
const field = fc.oneof({ arbitrary: valid, weight: 6 }, { arbitrary: fc.constantFrom(-1, 1.5, MAX + 1, Number.NaN), weight: 1 }, { arbitrary: fc.constantFrom(null, undefined), weight: 1 });
const usable = (value: number | null | undefined) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX;
/** A blank field is unfinished, not wrong. */
const wrong = (value: number | null | undefined) => value != null && !usable(value);

test('the month estimate shows the plan, the use and the top-up for the numbers typed, or says one is not usable', () => {
	fc.assert(
		fc.property(field, field, (moderation, digest) => {
			const shown = draw({ moderationCount: moderation, digestCount: digest, monthOne: undefined, monthTwo: undefined, monthThree: undefined });
			expect(shown.monthError).toBe(wrong(moderation) || wrong(digest));
			if (!usable(moderation) || !usable(digest)) {
				expect(shown.total).toBeUndefined();
				expect(shown.rows).toEqual([]);
			} else {
				const estimate = cost.estimateHostedMonth(moderation!, digest!);
				expect(shown.total).toBe(usd(estimate.cashCostUsd));
				expect(shown.rows).toEqual([
					usd(cost.MONTHLY_PLAN_USD),
					n(estimate.classifications),
					`${n(estimate.includedUsed)} / ${n(cost.INCLUDED_COMMENTS)}`,
					n(estimate.purchasedUsed),
					expect.stringMatching(new RegExp(`^${n(estimate.topupCredits)} \\S+ \\(\\${usd(estimate.topupCostUsd)}\\)$`)),
					n(estimate.remainingPurchasedCredits)
				]);
			}
		}),
		{ numRuns: 300 }
	);
});

test('the range forecast appears only once all three months are usable, and says when one is not', () => {
	fc.assert(
		fc.property(field, field, field, (monthOne, monthTwo, monthThree) => {
			const shown = draw({ moderationCount: undefined, digestCount: 0, monthOne, monthTwo, monthThree });
			const months = [monthOne, monthTwo, monthThree];
			if (months.every(usable)) {
				const forecast = cost.forecastMonths(months as number[])!;
				expect(shown.forecast).toContain(`${usd(forecast.lowCostUsd)}–${usd(forecast.highCostUsd)}`);
				expect(shown.forecast).toContain(`${n(forecast.lowComments)}–${n(forecast.highComments)}`);
				expect(shown.rangeError).toBe(false);
			} else {
				expect(shown.forecast).toBeUndefined();
				expect(shown.rangeError).toBe(months.some(wrong));
			}
		}),
		{ numRuns: 300 }
	);
});
