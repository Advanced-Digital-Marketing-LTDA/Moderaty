import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, test } from 'vitest';
import { METRICS, RATCHETS, compare, measure } from './lib.mjs';
import { parseArgs, run } from './run.mjs';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function repo(files) {
	const root = mkdtempSync(join(tmpdir(), 'ratchet-'));
	roots.push(root);
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
	execFileSync('git', ['init', '-q'], { cwd: root });
	execFileSync('git', ['add', '-A'], { cwd: root });
	return root;
}

const quietLog = () => {
	const lines = [];
	return { lines, info: m => lines.push(m), warn: m => lines.push(m), error: m => lines.push(m) };
};

/** One line of a test file, and the metrics it counts toward. */
const IN_TESTS = {
	"it('a', () => {});": ['test-cases'],
	'expect(1).toBe(1);': ['assertions'],
	'assert.equal(1, 1);': ['assertions'],
	"it.skip('b', () => {});": ['skipped-tests', 'test-cases'],
	"describe.todo('c');": ['skipped-tests'],
	"xit('d', () => {});": ['skipped-tests'],
	"test.only('e', () => {});": ['focused-tests', 'test-cases']
};
const IN_SOURCES = {
	'// @ts-ignore': ['ts-suppressions'],
	'// @ts-expect-error': ['ts-suppressions'],
	'// eslint-disable-next-line': ['lint-suppressions'],
	'<!-- svelte-ignore a11y_x -->': ['lint-suppressions'],
	'/* c8 ignore next */': ['coverage-suppressions'],
	'const x: any = 1;': ['explicit-any'],
	'const y = x as any;': ['explicit-any'],
	'const r: Record<string, any> = {};': ['explicit-any'],
	'let v: any[] = [];': ['explicit-any'],
	'const z = y as unknown as string;': ['double-casts']
};
const baselineArb = fc.record(Object.fromEntries(METRICS.map(({ id }) => [id, fc.nat({ max: 1000 })])));
const stepArb = fc.integer({ min: 1, max: 100 });
const idsGoing = (direction) => METRICS.filter((metric) => metric.direction === direction).map(({ id }) => id);

describe('measure', () => {
test('counts each metric in the files it applies to, exactly', () => {
		const times = fc.nat({ max: 3 });
		fc.assert(
			fc.property(fc.record(Object.fromEntries([...Object.keys(IN_TESTS), ...Object.keys(IN_SOURCES)].map((line) => [line, times]))), (counts) => {
				const write = (snippets) => Object.keys(snippets).flatMap((line) => Array(counts[line]).fill(line)).join('\n');
				const expected = Object.fromEntries(METRICS.map(({ id }) => [id, 0]));
				for (const [line, ids] of Object.entries({ ...IN_TESTS, ...IN_SOURCES })) for (const id of ids) expected[id] += counts[line];
				const root = repo({
					'src/a.test.ts': write(IN_TESTS),
					'src/b.ts': write(IN_SOURCES),
					'scripts/ratchets/self.test.mjs': `${write(IN_TESTS)}\n${write(IN_SOURCES)}`
				});
				expect(measure(root)).toEqual(expected);
			})
		);
	}, 180_000);

test('type metrics ignore test-only and non-typed files; test metrics ignore plain sources', () => {
		fc.assert(
			fc.property(fc.integer({ min: 1, max: 5 }), (times) => {
				const root = repo({
					'src/x.ts': "it.skip('not a test file', () => {});\n".repeat(times),
					'src/y.test.js': 'const a: any = 1;\n'.repeat(times)
				});
				const counts = measure(root);
				expect(counts['skipped-tests']).toBe(0);
				expect(counts['explicit-any']).toBe(0);
			})
		);
	}, 180_000);
});

describe('compare', () => {
	const base = { 'skipped-tests': 1, 'focused-tests': 0, 'test-cases': 10, assertions: 20, 'ts-suppressions': 2, 'lint-suppressions': 2, 'coverage-suppressions': 0, 'explicit-any': 5, 'double-casts': 3 };

test('a rise in a lower-is-better metric fails', () => {
		fc.assert(
			fc.property(baselineArb, fc.constantFrom(...idsGoing('down')), stepArb, (base, id, step) => {
				const { failures } = compare({ ...base, [id]: base[id] + step }, base);
				expect(failures).toEqual([{ id, direction: 'down', baseline: base[id], current: base[id] + step }]);
			})
		);
	});

test('a fall in a higher-is-better metric fails', () => {
		fc.assert(
			fc.property(baselineArb, fc.constantFrom(...idsGoing('up')), stepArb, (drawn, id, step) => {
				const base = { ...drawn, [id]: drawn[id] + step };
				const { failures } = compare({ ...base, [id]: drawn[id] }, base);
				expect(failures).toEqual([{ id, direction: 'up', baseline: base[id], current: drawn[id] }]);
			})
		);
	});

test('improvements are reported, not failed', () => {
		fc.assert(
			fc.property(baselineArb, fc.subarray(METRICS, { minLength: 1 }), stepArb, (drawn, better, step) => {
				const base = { ...drawn };
				const current = { ...drawn };
				for (const { id, direction } of better) (direction === 'down' ? base : current)[id] += step;
				const { failures, improvements } = compare(current, base);
				expect(failures).toEqual([]);
				expect(improvements.map((i) => i.id).sort()).toEqual(better.map((m) => m.id).sort());
			})
		);
	});

test('an unchanged tree passes silently', () => {
		fc.assert(
			fc.property(baselineArb, (base) => {
				expect(compare({ ...base }, base)).toEqual({ failures: [], improvements: [] });
			})
		);
	});

test('a missing or invalid baseline throws loudly', () => {
		const wrong = fc.oneof(fc.nat().map(String), fc.integer({ max: -1 }), fc.nat().map((n) => n + 0.5), fc.constantFrom(undefined, null));
		const brokenArb = fc.oneof(
			fc.tuple(baselineArb, fc.constantFrom(...METRICS), wrong).map(([base, { id }, value]) => ({ current: base, baseline: { ...base, [id]: value } })),
			fc.tuple(baselineArb, fc.constantFrom(null, undefined, {})).map(([current, baseline]) => ({ current, baseline }))
		);
		fc.assert(
			fc.property(brokenArb, ({ current, baseline }) => {
				expect(() => compare(current, baseline)).toThrow(/no valid integer/);
			})
		);
	});

test('a current value that was not measured throws instead of passing', () => {
		fc.assert(
			fc.property(baselineArb, fc.constantFrom(...METRICS), (base, { id }) => {
				const { [id]: _omitted, ...partial } = base;
				expect(() => compare(partial, base)).toThrow(`no measured integer for "${id}"`);
			})
		);
	});

test('only the selected ratchet is judged', () => {
		fc.assert(
			fc.property(baselineArb, fc.constantFrom(...METRICS), fc.constantFrom(...RATCHETS), stepArb, (drawn, metric, selected, step) => {
				const base = { ...drawn, [metric.id]: drawn[metric.id] + step };
				const worse = metric.direction === 'down' ? base[metric.id] + step : drawn[metric.id];
				const { failures } = compare({ ...base, [metric.id]: worse }, base, [selected]);
				expect(failures.map(({ id }) => id)).toEqual(selected === metric.ratchet ? [metric.id] : []);
			})
		);
	});
});

describe('run', () => {
test('--update writes a baseline that then passes, and a later regression exits 1', () => {
		fc.assert(
			fc.property(fc.nat({ max: 4 }), fc.integer({ min: 1, max: 4 }), (before, added) => {
				const anys = (count) => Array.from({ length: count }, (_, i) => `const a${i}: any = 1;\n`).join('');
				const root = repo({ 'src/a.ts': anys(before) });
				const log = quietLog();
				expect(run(['--root', root, '--update'], log)).toBe(0);
				expect(JSON.parse(readFileSync(join(root, '.github/ratchets/baselines.json'), 'utf8'))['explicit-any']).toBe(before);
				expect(run(['--root', root], log)).toBe(0);
				writeFileSync(join(root, 'src/a.ts'), anys(before + added));
				expect(run(['--root', root], log)).toBe(1);
				expect(log.lines.join('\n')).toContain(`Ratchet "explicit-any" rose: baseline ${before}, now ${before + added}`);
			})
		);
	}, 180_000);

test('--update for one ratchet preserves the other ratchets\' entries', () => {
		fc.assert(
			fc.property(fc.nat(), fc.nat({ max: 4 }), (kept, anys) => {
				const root = repo({ 'src/a.ts': 'const a: any = 1;\n'.repeat(anys) });
				const baseline = join(root, 'base.json');
				writeFileSync(baseline, JSON.stringify({ 'ts-suppressions': kept }));
				run(['--root', root, '--baseline', baseline, '--ratchet', 'type', '--update'], quietLog());
				const saved = JSON.parse(readFileSync(baseline, 'utf8'));
				expect(saved['ts-suppressions']).toBe(kept);
				expect(saved['explicit-any']).toBe(anys);
			})
		);
	}, 180_000);

test('a missing baseline file fails loudly instead of passing', () => {
		fc.assert(
			fc.property(fc.stringMatching(/^[a-z]{1,8}$/), (name) => {
				const root = repo({ [`src/${name}.ts`]: 'export {};\n' });
				expect(() => run(['--root', root], quietLog())).toThrow(/Baseline file not found: .*baselines\.json.*npm run ratchet:update/);
			})
		);
	}, 180_000);

test('unknown arguments and ratchet names are rejected', () => {
		const wordArb = fc.stringMatching(/^[a-z]{1,8}$/);
		fc.assert(
			fc.property(wordArb, fc.constantFrom('--root', '--ratchet', '--baseline'), (word, option) => {
				expect(() => parseArgs([`--x${word}`])).toThrow(/Unknown argument/);
				expect(() => parseArgs(['--ratchet', `x${word}`])).toThrow(/Unknown ratchet/);
				expect(() => parseArgs([option])).toThrow(/needs a value/);
			})
		);
	});
});

describe('ratchets workflow', () => {
	const workflow = readFileSync(new URL('../../.github/workflows/ratchets.yml', import.meta.url), 'utf8');

	test('judges the candidate with the base revision\'s scripts and baselines', () => {
		expect(workflow).toContain('ref: ${{ github.event.pull_request.base.sha }}');
		expect(workflow).toContain('--baseline "$policy/.github/ratchets/baselines.json"');
		expect(workflow).toContain('node "$policy/scripts/ratchets/run.mjs"');
		expect(workflow).toContain('--root "$GITHUB_WORKSPACE/candidate"');
	});

	test('bootstrap fallback is loud and never silent', () => {
		expect(workflow).toMatch(/::warning::Bootstrap/);
		expect(workflow).not.toContain('continue-on-error');
	});
});

describe('review workflows', () => {
	test.each(['ratchets.yml', 'adversarial-review.yml', 'claude-code-review.yml'])('%s pins every action to a full commit SHA', name => {
		const workflow = readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8');
		const uses = [...workflow.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map(match => match[1]);
		expect(uses.length).toBeGreaterThan(0);
		for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/);
	});
});
