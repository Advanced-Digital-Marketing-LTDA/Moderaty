import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
	MAP_PATH, approvedChanges, compareInventory, playwrightTests, verifyInventory, vitestListed, vitestRan, writeRequired
} from './inventory.mjs';

const word = fc.stringMatching(/^[a-z]{1,8}$/);
const identity = fc.record({
	file: word.map((name) => `src/${name}.test.ts`),
	project: fc.constantFrom('', 'chromium', 'webkit'),
	name: fc.array(word, { minLength: 1, maxLength: 3 }).map((parts) => parts.join(' > '))
});
const identityKey = (t) => JSON.stringify([t.file, t.project, t.name]);
const identities = (minLength) => fc.uniqueArray(identity, { minLength, maxLength: 12, selector: identityKey });
const passed = (tests) => tests.map((t) => ({ ...t, status: 'passed' }));
const tracked = (tests) => new Set(tests.map((t) => t.file));
const compare = (required, ran, approved = [], files = tracked([...required, ...ran])) =>
	compareInventory({ required, ran, approved, tracked: files });
const change = (from, to) => ({ from, to, reason: 'generated' });

/** A run of at least two tests, plus two different positions in it. */
const twoOf = identities(3).chain((tests) => fc.tuple(
	fc.constant(tests.slice(1)), fc.constant(tests[0]),
	fc.uniqueArray(fc.nat(tests.length - 2), { minLength: 2, maxLength: 2 })
));

describe('compareInventory', () => {
	test('accepts the required tests in any order, with any new tests added', () => {
		fc.assert(fc.property(identities(1).chain((tests) => fc.tuple(
			fc.constant(tests), fc.integer({ min: 1, max: tests.length }),
			fc.shuffledSubarray(tests, { minLength: tests.length })
		)), ([tests, keep, shuffled]) => {
			expect(compare(tests.slice(0, keep), passed(shuffled))).toEqual([]);
		}));
	});

	test('fails when a test is repeated, left out or swapped for another, even with equal totals', () => {
		fc.assert(fc.property(twoOf, ([required, other, [i, j]]) => {
			const duplicated = required.map((t, at) => (at === j ? required[i] : t));
			const swapped = required.map((t, at) => (at === j ? other : t));
			const omitted = required.filter((_, at) => at !== j);
			for (const ran of [duplicated, swapped, omitted]) {
				expect(compare(required, passed(ran))).not.toEqual([]);
			}
			// A repeat is rejected on its own, with nothing missing.
			expect(compare(required, passed([...required, required[i]]))).not.toEqual([]);
		}));
	});

	test('fails on any result other than a pass, on a file outside the revision and on an empty list', () => {
		fc.assert(fc.property(identities(2), fc.nat(), fc.constantFrom('failed', 'skipped', 'pending', 'todo', 'flaky'), (tests, n, status) => {
			const at = n % tests.length;
			const ran = passed(tests);
			expect(compare(tests, ran.map((t, i) => (i === at ? { ...t, status } : t)))).not.toEqual([]);
			const files = tracked(tests);
			files.delete(tests[at].file);
			expect(compare(tests, ran, [], files)).not.toEqual([]);
			expect(compare([], ran)).not.toEqual([]);
		}));
	});

	test('every reason names the test it is about, with its project', () => {
		fc.assert(fc.property(identities(3), ([missing, failed, renamed, ...kept]) => {
			const required = [missing, renamed, failed, ...kept];
			const ran = [...passed(kept), { ...failed, status: 'failed' }];
			const problems = compare(required, ran, [change(renamed, renamed)], new Set());
			const names = (t) => (problem) => problem.includes(t.file) && problem.includes(t.name) &&
				(!t.project || problem.includes(`[${t.project}]`));
			for (const t of [missing, failed, renamed, ...kept]) expect(problems.some(names(t))).toBe(true);
			expect(problems.every((problem) => problem.length > 0)).toBe(true);
			expect(compare([], passed(kept))).not.toContain('');
		}));
	});

	test('an approval excuses exactly the removal or rename it names', () => {
		fc.assert(fc.property(identities(4), (tests) => {
			const [gone, alsoGone, fresh, ...kept] = tests;
			const required = [gone, alsoGone, ...kept];
			const ran = passed(kept);
			expect(compare(required, ran, [change(gone, null)])).not.toEqual([]);
			expect(compare(required, ran, [change(gone, null), change(alsoGone, null)])).toEqual([]);
			const renamed = passed([fresh, ...kept]);
			expect(compare(required, renamed, [change(gone, fresh), change(alsoGone, null)])).toEqual([]);
			// The target must have run, must be new, and can stand in for one test only.
			expect(compare(required, ran, [change(gone, fresh), change(alsoGone, null)])).not.toEqual([]);
			expect(compare(required, renamed, [change(gone, fresh), change(alsoGone, fresh)])).not.toEqual([]);
			if (kept.length) expect(compare(required, renamed, [change(gone, kept[0]), change(alsoGone, null)])).not.toEqual([]);
		}));
	});
});

describe('approvedChanges', () => {
	const map = (changes) => ({ version: 1, changes });
	const entry = fc.record({ from: identity, to: fc.option(identity), reason: word });
	const entries = fc.uniqueArray(entry, { maxLength: 6, selector: (e) => identityKey(e.from) });

	test('only entries that are new in this PR approve anything', () => {
		fc.assert(fc.property(entries, fc.nat(), (changes, n) => {
			const split = n % (changes.length + 1);
			expect(approvedChanges(map(changes), map(changes.slice(0, split)))).toEqual(changes.slice(split));
		}));
	});

	test('a new target for an already listed test is a new approval', () => {
		fc.assert(fc.property(entry, identity, (old, drawn) => {
			// A draw of the listed target itself is renamed, so the target is always a new one.
			const target = old.to && identityKey(old.to) === identityKey(drawn) ? { ...drawn, name: `${drawn.name} again` } : drawn;
			const retargeted = { ...old, to: target };
			expect(approvedChanges(map([retargeted]), map([old]))).toEqual([retargeted]);
		}));
	});

	test('rejects a map or an entry with a missing part', () => {
		fc.assert(fc.property(entry, fc.constantFrom('from', 'to', 'reason'), (valid, part) => {
			const broken = { ...valid };
			delete broken[part];
			expect(() => approvedChanges(map([broken]), map([]))).toThrow('invalid rename map');
			expect(() => approvedChanges(map([]), map([broken]))).toThrow('invalid rename map');
			expect(() => approvedChanges({ changes: [] }, map([]))).toThrow('invalid rename map');
		}));
	});

	test('rejects a reason that is blank and a test without a file or a name', () => {
		const blank = fc.array(fc.constantFrom(' ', '\t', '\n'), { maxLength: 4 }).map((parts) => parts.join(''));
		fc.assert(fc.property(entry, blank, fc.constantFrom('file', 'name'), (valid, reason, part) => {
			const unnamed = { ...valid.from };
			delete unnamed[part];
			for (const broken of [{ ...valid, reason }, { ...valid, from: unnamed }, { ...valid, to: unnamed }]) {
				expect(() => approvedChanges(map([broken]), map([]))).toThrow('invalid rename map');
			}
		}));
	});
});

/** The reporter shapes, built from the same tests under a given checkout root. */
function vitestReports(tests, root) {
	const list = tests.map((t) => ({ file: join(root, t.file), name: t.name }));
	const report = { testResults: tests.map((t) => {
		const titles = t.name.split(' > ');
		return { name: join(root, t.file), assertionResults: [
			{ ancestorTitles: titles.slice(0, -1), title: titles.at(-1), status: 'passed' }
		] };
	}) };
	return { list, report };
}

function playwrightReport(tests, root, attempts) {
	const rootDir = join(root, 'e2e');
	const suites = tests.map((t) => {
		const titles = t.name.split(' > ');
		const spec = { title: titles.at(-1), file: t.file, tests: [
			{ projectName: t.project, status: 'expected', results: attempts }
		] };
		return titles.slice(0, -1).reduceRight((child, title) => ({ title: t.file, specs: [], suites: [Object.assign(child, { title })] }),
			{ title: t.file, specs: [spec] });
	});
	return { config: { rootDir }, errors: [], suites };
}

describe('report readers', () => {
	test('the same tests read the same from any checkout, listed or run', () => {
		fc.assert(fc.property(identities(1), word, word, (tests, base, head) => {
			const plain = tests.map((t) => ({ file: t.file, name: t.name }));
			expect(vitestListed(vitestReports(tests, `/${base}`).list, `/${base}`)).toEqual(plain);
			expect(vitestRan(vitestReports(tests, `/${head}`).report, `/${head}`))
				.toEqual(plain.map((t) => ({ ...t, status: 'passed' })));
			const browser = playwrightTests(playwrightReport(tests, `/${head}`, [{ status: 'passed' }]), `/${head}`);
			expect(browser).toEqual(tests.map((t) => ({ ...t, file: join('e2e', t.file), status: 'passed' })));
		}));
	});

	test('a browser test passes only on a single passing attempt', () => {
		const attempt = fc.record({ status: fc.constantFrom('passed', 'failed', 'timedOut', 'skipped') });
		fc.assert(fc.property(identities(1), fc.array(attempt, { maxLength: 3 }), (tests, attempts) => {
			const single = attempts.length === 1 && attempts[0].status === 'passed';
			for (const t of playwrightTests(playwrightReport(tests, '/r', attempts), '/r')) {
				expect(t.status === 'passed').toBe(single);
			}
		}));
	});

	test('a browser test that was not expected to pass, or a report missing a part, is rejected', () => {
		const outcome = fc.constantFrom('unexpected', 'flaky', 'skipped');
		fc.assert(fc.property(identities(1), outcome, fc.constantFrom('suites', 'config', 'errors'), (tests, status, part) => {
			const report = playwrightReport(tests, '/r', [{ status: 'passed' }]);
			const broken = { ...report };
			delete broken[part];
			expect(() => playwrightTests(broken, '/r')).toThrow('Test inventory rejected');
			const spec = (suite) => suite.specs[0]?.tests[0] ?? spec(suite.suites[0]);
			spec(report.suites[0]).status = status;
			expect(playwrightTests(report, '/r')[0].status).not.toBe('passed');
		}));
	});

	test('a browser report with errors is rejected', () => {
		fc.assert(fc.property(identities(1), word, (tests, message) => {
			const report = playwrightReport(tests, '/r', [{ status: 'passed' }]);
			expect(() => playwrightTests({ ...report, errors: [{ message }] }, '/r')).toThrow('reported errors');
		}));
	});
});

/** A repository with a base and a head commit, the two reports and the required list. */
function checkout(required, ran, changes) {
	const root = mkdtempSync(resolve(tmpdir(), 'meg-inventory-'));
	const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: root, encoding: 'utf8' }).trim();
	const write = (path, value) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
	};
	const commit = (message) => {
		git('add', '-A');
		git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message, '--allow-empty');
		return git('rev-parse', 'HEAD');
	};
	git('init', '-q');
	for (const t of [...required, ...ran]) for (const path of [t.file, join('e2e', t.file)]) write(path, '');
	write(MAP_PATH, { version: 1, changes: [] });
	const baseSha = commit('base');
	write(MAP_PATH, { version: 1, changes });
	const headSha = commit('head');
	write('lists/vitest.json', vitestReports(required, root).list);
	write('lists/playwright.json', playwrightReport(required, root, []));
	const requiredPath = join(root, 'required.json');
	const requiredSha256 = writeRequired({
		baseRoot: root, vitestList: join(root, 'lists/vitest.json'), playwrightList: join(root, 'lists/playwright.json'), out: requiredPath
	});
	write('vitest-results.json', vitestReports(ran, root).report);
	write('playwright-results.json', playwrightReport(ran, root, [{ status: 'passed' }]));
	const startedAt = new Date(Date.now() - 60_000).toISOString();
	write('start.txt', startedAt);
	const options = {
		requiredPath, requiredSha256, startedAt, root, baseSha, headSha,
		vitestReport: join(root, 'vitest-results.json'), playwrightReport: join(root, 'playwright-results.json')
	};
	return { root, options, remove: () => rmSync(root, { recursive: true, force: true }) };
}

describe('verifyInventory', () => {
	const scenario = identities(2).map((tests) => tests.map((t) => ({ ...t, project: '' })))
		.filter((tests) => new Set(tests.map(identityKey)).size === tests.length);

	test('checks both runners against the list built from the base, honoring only this revision\'s approvals', () => {
		fc.assert(fc.property(scenario, ([gone, ...kept]) => {
			const browser = (t) => ({ ...t, file: join('e2e', t.file) });
			const clean = checkout([gone, ...kept], [gone, ...kept], []);
			const dropped = checkout([gone, ...kept], kept, []);
			const approved = checkout([gone, ...kept], kept, [change(gone, null), change(browser(gone), null)]);
			try {
				expect(verifyInventory(clean.options)).toEqual([]);
				const problems = verifyInventory(dropped.options);
				for (const runner of ['vitest:', 'playwright:']) expect(problems.some((p) => p.startsWith(runner))).toBe(true);
				expect(verifyInventory(approved.options)).toEqual([]);
			} finally { clean.remove(); dropped.remove(); approved.remove(); }
		}), { numRuns: 100 });
	}, 300_000);

	test('refuses a changed list and a report that is empty or from before the run', () => {
		fc.assert(fc.property(scenario, fc.integer({ min: 1, max: 10_000 }), fc.constantFrom('vitestReport', 'playwrightReport'), (tests, seconds, key) => {
			const fixture = checkout(tests, tests, []);
			try {
				const { options } = fixture;
				const report = readFileSync(options[key], 'utf8');
				writeFileSync(options[key], '');
				expect(() => verifyInventory(options)).toThrow('fresh');
				writeFileSync(options[key], report);
				const start = Date.parse(options.startedAt);
				utimesSync(options[key], new Date(start), new Date(start));
				expect(verifyInventory(options)).toEqual([]);
				const old = new Date(start - seconds * 1000);
				utimesSync(options[key], old, old);
				expect(() => verifyInventory(options)).toThrow('fresh');
				utimesSync(options[key], new Date(), new Date());
				writeFileSync(options.requiredPath, JSON.stringify({ vitest: [], playwright: [] }));
				expect(() => verifyInventory(options)).toThrow('required list changed');
			} finally { fixture.remove(); }
		}), { numRuns: 100 });
	}, 120_000);

	test('the command line reports the same verdict through its exit code', () => {
		fc.assert(fc.property(scenario, fc.integer({ min: 1, max: 10_000 }), (tests, seconds) => {
			const fixture = checkout(tests, tests, []);
			try {
				const { options } = fixture;
				const command = () => spawnSync(process.execPath, [resolve('scripts/merge-evidence/inventory.mjs'), 'verify',
					options.requiredPath, options.vitestReport, options.playwrightReport, join(fixture.root, 'start.txt')],
				{ cwd: fixture.root, encoding: 'utf8', env: { ...process.env, MEG_REQUIRED_SHA256: options.requiredSha256,
					MEG_BASE_SHA: options.baseSha, MEG_HEAD_SHA: options.headSha } });
				expect(command().status).toBe(0);
				const old = new Date(Date.parse(options.startedAt) - seconds * 1000);
				utimesSync(options.vitestReport, old, old);
				expect(command().stderr).toContain('fresh');
				utimesSync(options.vitestReport, new Date(), new Date());
				writeFileSync(options.requiredPath, JSON.stringify({ vitest: [], playwright: [] }));
				const tampered = command();
				expect(tampered.status).toBe(1);
				expect(tampered.stderr).toContain('required list changed');
			} finally { fixture.remove(); }
		}), { numRuns: 100 });
	}, 150_000);
});
