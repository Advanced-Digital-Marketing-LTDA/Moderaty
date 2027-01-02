import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { verifyFiles, verifyReceipt } from '../verify.mjs';
import { verifyCheckout } from '../checkout.mjs';

const COMMAND = 'npm test -- --reporter=json --outputFile=.merge-evidence/vitest-results.json';
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const script = (name) => new URL(`../${name}.mjs`, import.meta.url).pathname;

const shaArb = fc.stringMatching(/^[a-f0-9]{40}$/);
const wordArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/);
const startArb = fc.integer({ min: Date.parse('2001-01-01'), max: Date.parse('2090-01-01') });
const contextArb = fc.record({ headSha: shaArb, baseSha: shaArb, startedAt: startArb.map((at) => new Date(at).toISOString()) });
const noteArb = fc.record({ check: wordArb, severity: fc.constantFrom('info', 'warn'), summary: wordArb });

function receiptFor({ headSha, baseSha, startedAt }, { count = 2, after = 1000, notes = [] } = {}) {
	return {
		schema: 'merge-evidence/receipt/v1', generatedAt: new Date(Date.parse(startedAt) + after).toISOString(),
		pr: { head_sha: headSha, base_sha: baseSha },
		observed: { command: COMMAND, exit_code: 0, totals: { run: count, passed: count, failed: 0, skipped: 0 } },
		diff: { tests: { added: [], deleted: [], skipped_added: [], focused: [] }, sensitive_paths: [], lockfiles: [], snapshots: [] },
		verdict: 'PASS', discrepancies: notes
	};
}
/** A context and a receipt that passes in it. */
const passingArb = fc.tuple(contextArb, fc.record({ count: fc.integer({ min: 1, max: 5000 }), after: fc.nat({ max: 3_600_000 }), notes: fc.array(noteArb, { maxLength: 3 }) }))
	.map(([context, options]) => ({ context, receipt: receiptFor(context, options) }));

const resultsOf = (statuses) => JSON.stringify({ testResults: [{ assertionResults: statuses.map((status, index) => ({ fullName: `test ${index}`, status })) }] });

function writeReport(path, value, at) {
	writeFileSync(path, value);
	utimesSync(path, new Date(at), new Date(at));
}

function inFolder(prefix, use) {
	const dir = mkdtempSync(resolve(tmpdir(), prefix));
	try { return use(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function repository(dir) {
	const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: dir, encoding: 'utf8' }).trim();
	git('init', '-q'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Fixture');
	git('config', 'commit.gpgsign', 'false');
	const commit = (path, content) => {
		mkdirSync(dirname(resolve(dir, path)), { recursive: true });
		writeFileSync(resolve(dir, path), content);
		git('add', '.'); git('commit', '-qm', path);
		return git('rev-parse', 'HEAD');
	};
	return { git, commit };
}

/** Every path the gate may not change without the owner. */
const protectedArb = fc.oneof(
	fc.constantFrom('.merge-evidence.yml', '.github/merge-evidence-policy.yml', '.github/merge-evidence-test-map.json', '.github/workflows/merge-evidence.yml'),
	wordArb.map((name) => `scripts/merge-evidence/${name}.mjs`)
);
const ordinaryArb = fc.oneof(wordArb.map((name) => `src/${name}.js`), wordArb.map((name) => `${name}.yml`));

test('accepts evidence from a fresh successful execution at the requested revision', () => {
	fc.assert(fc.property(passingArb, ({ context, receipt }) => {
		assert.deepEqual(verifyReceipt(receipt, context), receipt.discrepancies);
	}));
});

const other = (sha) => `${sha[0] === 'a' ? 'b' : 'a'}${sha.slice(1)}`;
const positive = fc.integer({ min: 1, max: 1000 });
const nothing = fc.constant(null);
for (const [name, changeArb, change] of [
	['report ingestion', wordArb.filter((word) => word !== 'run'), (r, source) => { r.observed.source = source; }],
	['no evidence', fc.constantFrom('no_evidence', 'no_test_command'), (r, flag) => { r.observed[flag] = true; }],
	['zero tests', nothing, (r) => { r.observed.totals = { run: 0, passed: 0, failed: 0, skipped: 0 }; }],
	['only skipped tests', positive, (r, count) => { r.observed.totals = { run: count, passed: 0, failed: 0, skipped: count }; }],
	['a genuine process failure', fc.integer().filter((code) => code !== 0), (r, code) => { r.observed.exit_code = code; }],
	['a failed assertion', positive, (r, failed) => { r.observed.totals.failed = failed; r.observed.totals.run += failed; }],
	['an old report', fc.integer({ min: 1001, max: 1_000_000_000 }), (r, age, { startedAt }) => { r.generatedAt = new Date(Date.parse(startedAt) - age).toISOString(); }],
	['another head', nothing, (r, _, { headSha }) => { r.pr.head_sha = other(headSha); }],
	['another base', nothing, (r, _, { baseSha }) => { r.pr.base_sha = other(baseSha); }],
	['an unreliable diff', nothing, (r) => { r.diff.unreliable = true; }],
	['an incomplete diff', fc.constantFrom('added', 'deleted', 'skipped_added', 'focused', 'sensitive_paths', 'lockfiles', 'snapshots'), (r, list) => {
		delete (list in r.diff ? r.diff : r.diff.tests)[list];
	}],
	['a neutral abstention', fc.constantFrom('NEUTRAL', 'SKIPPED', undefined), (r, verdict) => { r.verdict = verdict; }],
	['a contradicted claim', fc.boolean(), (r, listed) => {
		r.verdict = 'FAIL';
		r.discrepancies = listed ? [{ check: 'C1', severity: 'fail', summary: 'claim' }] : [];
	}],
	['a different command', wordArb, (r, word) => { r.observed.command = `${COMMAND} ${word}`; }],
	['inconsistent totals', positive, (r, extra) => { r.observed.totals.run += extra; }],
	['an invalid timestamp', fc.oneof(wordArb.map((word) => `invalid ${word}`), fc.integer({ min: 2100, max: 9999 }).map(String)), (r, text) => { r.generatedAt = text; }]
]) test(`rejects ${name} rather than allowing an upstream green job`, () => {
	fc.assert(fc.property(passingArb, changeArb, ({ context, receipt }, value) => {
		change(receipt, value, context);
		assert.throws(() => verifyReceipt(receipt, context), /Merge evidence rejected/);
	}));
});

test('blocks review findings without claiming they are approved', () => {
	const findingArb = fc.record({ check: wordArb, severity: fc.constant('needs-human'), summary: wordArb });
	fc.assert(fc.property(passingArb, findingArb, ({ context, receipt }, finding) => {
		receipt.verdict = 'NEEDS_HUMAN';
		receipt.discrepancies = [...receipt.discrepancies, finding];
		assert.throws(() => verifyReceipt(receipt, context), new RegExp(`owner review.*${finding.check}: ${finding.summary}`));
	}));
});

/** Text that is no JSON: something valid, cut short or with a stray start. */
const brokenJsonArb = fc.oneof(
	fc.object({ maxDepth: 2 }).map((value) => JSON.stringify(value).slice(0, -1)),
	wordArb.map((word) => `{${word}`)
);

for (const target of ['receipt', 'report']) test(`malformed ${target} fails the CLI with file context`, () => {
	fc.assert(fc.property(contextArb, brokenJsonArb, (context, broken) => {
		inFolder('meg-json-', (dir) => {
			const at = Date.parse(context.startedAt) + 1000;
			writeFileSync(resolve(dir, 'receipt.json'), JSON.stringify(receiptFor(context)));
			writeReport(resolve(dir, 'report.json'), resultsOf(['passed', 'passed']), at);
			writeReport(resolve(dir, `${target}.json`), broken, at);
			writeFileSync(resolve(dir, 'start.txt'), context.startedAt);
			const run = spawnSync(process.execPath, [script('verify'), resolve(dir, 'receipt.json'), resolve(dir, 'report.json'), resolve(dir, 'start.txt')],
				{ env: { ...process.env, MEG_HEAD_SHA: context.headSha, MEG_BASE_SHA: context.baseSha,
					MEG_RECEIPT_SHA256: digest(resolve(dir, 'receipt.json')) }, encoding: 'utf8' });
			assert.equal(run.status, 1);
			assert(run.stderr.includes('invalid JSON in ' + target), run.stderr);
			assert.doesNotMatch(run.stdout, /verified/);
		});
	}));
});

test('malformed manifest fails preparation with file context', () => {
	fc.assert(fc.property(brokenJsonArb, (broken) => {
		inFolder('meg-manifest-', (dir) => {
			writeFileSync(resolve(dir, 'package.json'), broken);
			const run = spawnSync(process.execPath, [script('prepare')], { cwd: dir, encoding: 'utf8' });
			assert.notEqual(run.status, 0);
			assert.match(run.stderr, /invalid JSON in package.json/);
		});
	}));
});

test('fixture harness refuses arbitrary tool and output CLI paths', () => {
	fc.assert(fc.property(fc.array(wordArb, { minLength: 1, maxLength: 3 }), (names) => {
		const paths = names.map((name) => resolve(tmpdir(), 'untrusted', name));
		const run = spawnSync(process.execPath, [script('examples'), ...paths], { encoding: 'utf8' });
		assert.notEqual(run.status, 0);
		assert.match(run.stderr, /does not accept CLI paths/);
		assert.equal(paths.some((path) => existsSync(path)), false);
	}));
});

function runVerifier(dir, headSha, baseSha) {
	return spawnSync(process.execPath, [script('verify'), 'receipt.json', 'report.json', 'start.txt'], { cwd: dir, encoding: 'utf8', env: { ...process.env,
		MEG_HEAD_SHA: headSha, MEG_BASE_SHA: baseSha, MEG_RECEIPT_SHA256: digest(resolve(dir, 'receipt.json')) } });
}

test('CLI independently verifies the diff and blocks changes to its own policy', () => {
	fc.assert(fc.property(protectedArb, ordinaryArb, startArb, (policy, ordinary, start) => {
		inFolder('meg-diff-', (dir) => {
			const { git, commit } = repository(dir);
			const context = { startedAt: new Date(start).toISOString() };
			context.baseSha = commit(ordinary, 'base');
			context.headSha = commit(policy, 'severity: {}');
			writeFileSync(resolve(dir, 'receipt.json'), JSON.stringify(receiptFor(context)));
			writeReport(resolve(dir, 'report.json'), resultsOf(['passed', 'passed']), start + 1000);
			writeFileSync(resolve(dir, 'start.txt'), context.startedAt);
			const run = runVerifier(dir, context.headSha, context.baseSha);
			assert.equal(run.status, 1);
			assert(run.stderr.includes('owner review required for gate changes: ' + policy), run.stderr);
			// The same syntactically valid receipt cannot pass outside its checkout.
			git('checkout', '--detach', '-q', context.baseSha);
			const wrong = runVerifier(dir, context.headSha, context.baseSha);
			assert.equal(wrong.status, 1);
			assert.match(wrong.stderr, /checkout.*revision/);
		});
	}));
});

test('requires freshly written per-test results that agree with the receipt', () => {
	const digestArb = fc.stringMatching(/^[a-f0-9]{64}$/);
	fc.assert(fc.property(contextArb, fc.integer({ min: 1, max: 30 }), fc.nat(), digestArb, fc.integer({ min: 1, max: 1_000_000_000 }), fc.constantFrom('failed', 'skipped', 'pending'), (context, count, at, wrongDigest, age, bad) => {
		inFolder('meg-report-', (dir) => {
			const receiptPath = resolve(dir, 'receipt.json'); const reportPath = resolve(dir, 'report.json');
			const start = Date.parse(context.startedAt);
			const passed = Array(count).fill('passed');
			writeFileSync(receiptPath, JSON.stringify(receiptFor(context, { count })));
			writeReport(reportPath, resultsOf(passed), start + 1000);
			const execution = { ...context, receiptSha256: digest(receiptPath) };
			assert.throws(() => verifyFiles(receiptPath, reportPath, context), /receipt digest/);
			assert.throws(() => verifyFiles(receiptPath, reportPath, { ...execution, receiptSha256: wrongDigest }), /receipt digest/);
			assert.doesNotThrow(() => verifyFiles(receiptPath, reportPath, execution));
			writeReport(reportPath, resultsOf(passed), start - age * 1000);
			assert.throws(() => verifyFiles(receiptPath, reportPath, execution), /fresh report/);
			writeReport(reportPath, resultsOf(passed.slice(1)), start + 1000);
			assert.throws(() => verifyFiles(receiptPath, reportPath, execution), /count mismatch/);
			writeReport(reportPath, resultsOf(passed.with(at % count, bad)), start + 1000);
			assert.throws(() => verifyFiles(receiptPath, reportPath, execution), /outcomes disagree/);
		});
	}));
});

test('preparation removes stale artifacts and refuses a narrowed npm test script', () => {
	const narrowedArb = fc.oneof(wordArb.map((word) => `vitest run ${word}`), wordArb.map((word) => `vitest run --exclude ${word}`), wordArb.map((word) => `echo ${word}`));
	fc.assert(fc.property(narrowedArb, fc.string(), (narrowed, stale) => {
		inFolder('meg-prepare-', (dir) => {
			const prepare = () => spawnSync(process.execPath, [script('prepare')], { cwd: dir, env: { ...process.env, GITHUB_WORKSPACE: dir }, encoding: 'utf8' });
			writeFileSync(resolve(dir, 'receipt.json'), stale);
			writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ scripts: { test: narrowed } }));
			const rejected = prepare();
			assert.notEqual(rejected.status, 0, 'narrowing the actual command must block the gate');
			assert.match(rejected.stderr, /vitest run/);
			writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
			const accepted = prepare();
			assert.equal(accepted.status, 0, accepted.stderr);
			assert.equal(existsSync(resolve(dir, 'receipt.json')), false);
		});
	}));
});

for (const [scenario, caseArb, check] of [
	['renamed policy', fc.tuple(protectedArb, ordinaryArb), ({ git, commit }, dir, [policy, renamed]) => {
		const baseSha = commit(policy, 'severity: {}');
		mkdirSync(dirname(resolve(dir, renamed)), { recursive: true });
		git('mv', policy, renamed); git('commit', '-qm', 'head');
		assert.throws(() => verifyCheckout({ baseSha, headSha: git('rev-parse', 'HEAD') }, dir),
			(error) => error.message.endsWith('owner review required for gate changes: ' + policy));
	}],
	// More than 64 MiB of patch, which is more than one read of git's output can hold.
	['large ordinary patch', fc.tuple(ordinaryArb, fc.integer({ min: 4_800_000, max: 5_000_000 })), ({ commit }, dir, [path, lines]) => {
		const baseSha = commit('.merge-evidence.yml', 'severity: {}');
		const headSha = commit(path, 'ordinary line\n'.repeat(lines));
		assert.doesNotThrow(() => verifyCheckout({ baseSha, headSha }, dir));
	}],
	['missing base diagnostic', fc.tuple(ordinaryArb, shaArb), ({ commit }, dir, [path, missing]) => {
		const headSha = commit(path, 'ordinary line\n');
		assert.throws(() => verifyCheckout({ baseSha: missing, headSha }, dir),
			new RegExp(`PR diff could not be independently verified: fatal: Not a valid commit name ${missing}`));
	}]
]) test(`checkout handles ${scenario}`, () => {
	fc.assert(fc.property(caseArb, (drawn) => {
		inFolder('meg-checkout-', (dir) => check(repository(dir), dir, drawn));
	}));
});

test('runtime skips require owner review even when other tests pass', () => {
	fc.assert(fc.property(passingArb, positive, ({ context, receipt }, skipped) => {
		receipt.observed.totals.run += skipped;
		receipt.observed.totals.skipped = skipped;
		assert.throws(() => verifyReceipt(receipt, context), /owner review.*skipped/);
	}));
});
