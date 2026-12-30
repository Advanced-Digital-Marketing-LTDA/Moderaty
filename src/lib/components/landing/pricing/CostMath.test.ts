import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as fc from 'fast-check';
import { compile, parse } from 'svelte/compiler';
import { render } from 'svelte/server';
import { ModuleKind, transpileModule } from 'typescript';
import { expect, test } from 'vitest';
import { withoutHtmlComments } from '../../../../routes/blogs/article-text';
import * as cost from '$lib/landing/cost';
import * as plans from '$lib/landing/plans';
import Reveal from '../Reveal.svelte';
import type CostMath from './CostMath.svelte';

const source = readFileSync(new URL('./CostMath.svelte', import.meta.url), 'utf8');
const INPUTS = ['moderationCount', 'digestCount', 'monthOne', 'monthTwo', 'monthThree'] as const;
type Inputs = Record<(typeof INPUTS)[number], number | null | undefined>;

// The five form fields start from values the test holds; everything else is the real component.
const edits = parse(source, { modern: true }).instance!.content.body
	.flatMap((node) => (node.type === 'VariableDeclaration' ? node.declarations : []))
	.flatMap((node) => {
		if (node.id.type !== 'Identifier' || !(INPUTS as readonly string[]).includes(node.id.name)) return [];
		if (node.init?.type !== 'CallExpression') throw new Error('Calculator input state was not found');
		const initial = node.init.arguments[0] as unknown as { start: number; end: number };
		return [{ start: initial.start, end: initial.end, name: node.id.name }];
	});
if (edits.length !== INPUTS.length) throw new Error('Every calculator input must be supplied');
const template = edits.toSorted((a, b) => b.start - a.start).reduce((text, edit) => `${text.slice(0, edit.start)}globalThis.__inputs.${edit.name}${text.slice(edit.end)}`, source);
const { outputText } = transpileModule(compile(template, { generate: 'server', runes: true }).js.code, {
	compilerOptions: { module: ModuleKind.CommonJS, esModuleInterop: false }
});
const dependencies: Record<string, unknown> = {
	'svelte/internal/server': createRequire(import.meta.url)('svelte/internal/server'),
	'$app/state': { page: { data: { locale: 'en' } } },
	'../Reveal.svelte': { default: Reveal },
	'$lib/landing/cost': cost,
	'$lib/landing/plans': plans
};
const exported: { default?: typeof CostMath } = {};
new Function('require', 'exports', outputText)((id: string) => {
	if (!(id in dependencies)) throw new Error(`Unexpected calculator import: ${id}`);
	return dependencies[id];
}, exported);

function draw(inputs: Inputs) {
	(globalThis as unknown as { __inputs: Inputs }).__inputs = inputs;
	const body = withoutHtmlComments(render(exported.default!).body);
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
				return;
			}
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
				return;
			}
			expect(shown.forecast).toBeUndefined();
			expect(shown.rangeError).toBe(months.some(wrong));
		}),
		{ numRuns: 300 }
	);
});
