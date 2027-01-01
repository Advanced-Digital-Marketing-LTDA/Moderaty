import * as fc from 'fast-check';
import * as svelte from 'svelte';
import { render } from 'svelte/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { compileComponent } from '../../../../tests/support/compileComponent';
import { visibleText, withoutHtmlComments } from '../../blogs/article-text';
import EmptyState from '$lib/EmptyState.svelte';
import ArticleContents from '$lib/components/blogs/ArticleContents.svelte';
import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
import TableScroll from '$lib/components/blogs/TableScroll.svelte';
import { PUBLIC_BLOG_ROUTE_IDS, PUBLIC_PAGES, llmsTxt, sitemapXml } from '$lib/server/siteIndex';
import * as money from '$lib/tools/youtube-money';
import * as content from '$lib/tools/youtube-money-content';
import * as format from '$lib/tools/youtube-money-format';

const env = vi.hoisted(() => ({ APP_URL: 'https://preview.example' }));
vi.mock('$env/dynamic/private', () => ({ env }));

const engine = { fault: null as Error | null };
const page = compileComponent(new URL('./+page.svelte', import.meta.url), {
	values: ['contentType', 'longForm', 'shorts', 'goalUsd', 'nicheName', 'monetizedShare', 'run', 'nicheResult', 'resultsEl'],
	functions: ['calculateNow'],
	modules: {
		svelte,
		'$lib/EmptyState.svelte': { default: EmptyState },
		'$lib/components/blogs/BlogMeta.svelte': { default: BlogMeta },
		'$lib/components/blogs/ArticleContents.svelte': { default: ArticleContents },
		'$lib/components/blogs/TableScroll.svelte': { default: TableScroll },
		'$lib/tools/youtube-money': {
			...money,
			runCalculator: (form: money.CalculatorForm) => {
				if (engine.fault) throw engine.fault;
				return money.runCalculator(form);
			}
		},
		'$lib/tools/youtube-money-format': format,
		'$lib/tools/youtube-money-content': content
	}
});

const network = vi.fn();
beforeEach(() => vi.stubGlobal('fetch', network));
afterEach(() => {
	engine.fault = null;
	network.mockReset();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const views = fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 100_000_000 }).map(String) }, fc.constantFrom('', '-1', 'lots'));
// Up to three decimals, so a figure rounded to cents would show.
const rpm = fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 500_000 }).map((thousandths) => String(thousandths / 1000)) }, fc.constantFrom('', '0', 'free'));
const typed = fc.record({
	contentType: fc.constantFrom('long-form', 'shorts', 'both'),
	longForm: fc.record({ views, rpm }),
	shorts: fc.record({ views, rpm }),
	goalUsd: fc.oneof(fc.constant(''), fc.integer({ min: 1, max: 100_000 }).map(String)),
	nicheName: fc.constantFrom('', ...content.NICHE_CPM_ROWS.map((row) => row.niche)),
	monetizedShare: fc.oneof(fc.integer({ min: 1, max: 100 }).map(String), fc.constantFrom('', '101'))
});
type Typed = typeof typed extends fc.Arbitrary<infer T> ? T : never;

const data = { siteOrigin: 'https://preview.example', canonical: null, locale: 'en' as const };
const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

function draw(values: Partial<Record<string, unknown>>) {
	Object.assign(page.state, { run: null, nicheResult: null, resultsEl: undefined }, values);
	const body = withoutHtmlComments(render(page.Component, { props: { data } }).body);
	const [form, results] = body.split(/<div class="results[^>]*>/);
	return { form, results: results.split('</section>')[0] };
}

/** Fills the form, submits it, and draws what the page shows afterwards. */
async function submit(fields: Typed) {
	const focus = vi.fn();
	draw({ ...fields, resultsEl: { focus } });
	const preventDefault = vi.fn();
	await page.handles.calculateNow({ preventDefault });
	const { run, nicheResult } = page.handles.read() as { run: money.CalcRun; nicheResult: { run: money.NicheRun } | null };
	expect(preventDefault).toHaveBeenCalled();
	// The results take focus, so a screen reader reads them once.
	expect(focus).toHaveBeenCalledTimes(1);
	expect(network).not.toHaveBeenCalled();
	return { run, nicheResult, shown: draw({ ...fields, run, nicheResult }).results };
}

test('nothing is judged before the visitor submits', () => {
	fc.assert(
		fc.property(typed, (fields) => {
			const { form, results } = draw(fields);
			expect(form + results).not.toContain('role="alert"');
			expect(results).not.toContain('<dl');
		}),
		{ numRuns: 100 }
	);
});

test('a submit computes from exactly what was typed and shows the result or the reason', async () => {
	await fc.assert(
		fc.asyncProperty(typed, async (fields) => {
			const { run, nicheResult, shown } = await submit(fields);
			expect(run).toEqual(money.runCalculator({
				contentType: fields.contentType as money.CalculatorForm['contentType'],
				longFormViews: fields.longForm.views,
				longFormRpm: fields.longForm.rpm,
				shortsViews: fields.shorts.views,
				shortsRpm: fields.shorts.rpm,
				goalUsd: fields.goalUsd
			}));
			if (run.ok) {
				expect(shown).toContain(format.formatUsd(run.outputs.monthlyUsd));
				expect(shown).toContain(format.formatUsd(run.outputs.yearlyUsd));
				// RPMs keep the typed decimals.
				for (const stream of run.streams) {
					expect(shown).toContain(`× ${format.formatRpm(stream.rpm)} =`);
					if (run.streams.length > 1) expect(shown).toContain(`<td>${format.formatRpm(stream.rpm)}</td>`);
				}
			} else {
				expect(shown).toContain(escaped(run.error));
				expect(shown).not.toContain('<dl');
			}
			const row = content.NICHE_CPM_ROWS.find((candidate) => candidate.niche === fields.nicheName);
			if (!row || fields.contentType === 'shorts') expect(nicheResult).toBeNull();
			else {
				const range = money.runNiche(fields.monetizedShare, row.cpmLow, row.cpmHigh);
				expect(nicheResult!.run).toEqual(range);
				expect(shown).toContain(range.ok ? `${format.formatRpm(range.rpmLow)} to ${format.formatRpm(range.rpmHigh)}` : escaped(range.error));
			}
		}),
		{ numRuns: 200 }
	);
});

test('an unexpected fault is logged and shown only as a generic message', async () => {
	const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
	await fc.assert(
		fc.asyncProperty(typed, fc.uuid(), async (fields, secret) => {
			logged.mockClear();
			engine.fault = new Error(secret);
			const { shown } = await submit(fields);
			expect(shown).toContain(money.UNEXPECTED_ERROR_MESSAGE);
			expect(shown).not.toContain(secret);
			expect(logged).toHaveBeenCalledWith(expect.any(String), engine.fault);
		}),
		{ numRuns: 100 }
	);
});

test('every field has its own label, whichever content type is chosen', () => {
	for (const contentType of ['long-form', 'shorts', 'both']) {
		const { form } = draw({ contentType, longForm: { views: '', rpm: '' }, shorts: { views: '', rpm: '' }, goalUsd: '', nicheName: '', monetizedShare: '' });
		const labelled = [...form.matchAll(/<label[^>]* for="([^"]+)"/g)].map((match) => match[1]);
		// Radios are named by the label that wraps them.
		const fields = [...form.matchAll(/<(?:input|select)\b[^>]*>/g)].map(([tag]) => tag).filter((tag) => !tag.includes('type="radio"'));
		const ids = fields.map((tag) => / id="([^"]+)"/.exec(tag)?.[1]);
		expect(ids.length).toBeGreaterThan(0);
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) expect(labelled).toContain(id);
		for (const id of labelled) expect(ids).toContain(id);
		const radios = [...form.matchAll(/<input\b[^>]*type="radio"[^>]*>/g)];
		const wrapped = [...form.matchAll(/<label[^>]*>\s*<input\b[^>]*type="radio"[^>]*>([\s\S]*?)<\/label>/g)].map(([, name]) => visibleText(name).trim());
		expect(radios.length).toBeGreaterThan(0);
		expect(wrapped).toHaveLength(radios.length);
		expect(wrapped.every(Boolean)).toBe(true);
		expect(new Set(wrapped).size).toBe(wrapped.length);
	}
});

test('the calculator is listed for search engines under any origin and needs no database', () => {
	const { path } = content.YOUTUBE_MONEY_CALCULATOR;
	fc.assert(
		fc.property(fc.domain(), (host) => {
			env.APP_URL = `https://${host}`;
			expect(sitemapXml()).toContain(`<loc>${env.APP_URL}${path}</loc>`);
			expect(llmsTxt()).toContain(`](${env.APP_URL}${path})`);
		})
	);
	expect(PUBLIC_PAGES).toContain(path);
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain(path.replace(/\/$/, ''));
});
