// Checks which tests ran, not only how many. The required list comes from the
// base revision; every entry must run exactly once, unless this PR adds an
// entry to the rename and removal map that accounts for it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseJson, readJson } from './json.mjs';

export const MAP_PATH = '.github/merge-evidence-test-map.json';

function requireInventory(condition, message) {
	if (!condition) throw new Error(`Test inventory rejected: ${message}`);
}

const testId = ({ file, project = '', name }) => JSON.stringify([file, project, name]);
const label = ({ file, project = '', name }) => `${file}${project ? ` [${project}]` : ''} > ${name}`;

/** `vitest list --staticParse=false --json` output. */
export function vitestListed(list, root) {
	requireInventory(Array.isArray(list), 'invalid Vitest list');
	return list.map((test) => ({ file: relative(root, test.file), name: test.name }));
}

/** Vitest JSON reporter output. */
export function vitestRan(report, root) {
	requireInventory(Array.isArray(report?.testResults), 'invalid Vitest report');
	return report.testResults.flatMap((file) => file.assertionResults.map((test) => ({
		file: relative(root, file.name),
		name: [...test.ancestorTitles, test.title].join(' > '),
		status: test.status
	})));
}

/** Playwright JSON reporter output, from a run or from `--list`. */
export function playwrightTests(report, root) {
	requireInventory(Array.isArray(report?.suites) && typeof report.config?.rootDir === 'string', 'invalid Playwright report');
	requireInventory(report.errors?.length === 0, 'Playwright reported errors');
	const collect = (suite, titles) => [
		...(suite.specs ?? []).flatMap((spec) => spec.tests.map((test) => ({
			file: relative(root, resolve(report.config.rootDir, spec.file)),
			project: test.projectName,
			name: [...titles, spec.title].join(' > '),
			status: playwrightStatus(test)
		}))),
		...(suite.suites ?? []).flatMap((child) => collect(child, [...titles, child.title]))
	];
	// Each top-level suite is a file, which the file field already names.
	return report.suites.flatMap((suite) => collect(suite, []));
}

// Only a first-attempt pass counts: retries, expected failures and skips do not.
function playwrightStatus(test) {
	const passed = test.status === 'expected' && test.results.length === 1 && test.results[0].status === 'passed';
	return passed ? 'passed' : `${test.status} after ${test.results.length} attempt(s)`;
}

function validTest(test) {
	return typeof test?.file === 'string' && typeof test.name === 'string' &&
		['string', 'undefined'].includes(typeof test.project);
}

/** Entries this PR adds to the map. Older entries never approve a later removal. */
export function approvedChanges(headMap, baseMap) {
	const entries = (map) => {
		requireInventory(map?.version === 1 && Array.isArray(map.changes), 'invalid rename map');
		for (const change of map.changes) {
			requireInventory(validTest(change?.from) && (change.to === null || validTest(change.to)) &&
				typeof change.reason === 'string' && change.reason.trim() !== '', 'invalid rename map entry');
		}
		return map.changes;
	};
	const key = (change) => JSON.stringify([testId(change.from), change.to && testId(change.to)]);
	const old = new Set(entries(baseMap).map(key));
	return entries(headMap).filter((change) => !old.has(key(change)));
}

/** Every reason the run does not match the required list. Empty means it does. */
export function compareInventory({ required, ran, approved, tracked }) {
	const problems = required.length ? [] : ['the required test list is empty'];
	const seen = new Set();
	for (const test of ran) {
		const id = testId(test);
		if (seen.has(id)) problems.push(`ran more than once: ${label(test)}`);
		seen.add(id);
		if (test.status !== 'passed') problems.push(`did not pass (${test.status}): ${label(test)}`);
		if (!tracked.has(test.file)) problems.push(`file is not in this revision: ${label(test)}`);
	}
	const requiredById = new Map(required.map((test) => [testId(test), test]));
	const approvals = new Map(approved.map((change) => [testId(change.from), change]));
	const targets = new Set();
	for (const [id, test] of requiredById) {
		if (seen.has(id)) continue;
		const change = approvals.get(id);
		if (!change) problems.push(`missing: ${label(test)}`);
		else if (change.to !== null) {
			const target = testId(change.to);
			// A rename must point at its own new test, or it is a removal in disguise.
			if (!seen.has(target) || requiredById.has(target) || targets.has(target)) {
				problems.push(`renamed to a test that is not new: ${label(test)}`);
			}
			targets.add(target);
		}
	}
	return problems;
}

const digest = (text) => createHash('sha256').update(text).digest('hex');

/** Build the required list from the base checkout; returns its digest. */
export function writeRequired({ baseRoot, vitestList, playwrightList, out }) {
	const text = JSON.stringify({
		vitest: vitestListed(readJson(vitestList, 'Vitest list'), baseRoot),
		playwright: playwrightTests(readJson(playwrightList, 'Playwright list'), baseRoot)
			.map(({ file, project, name }) => ({ file, project, name }))
	});
	writeFileSync(out, text);
	return digest(text);
}

function freshReport(path, startedAt) {
	const stat = statSync(path);
	requireInventory(stat.isFile() && stat.size > 0 && stat.mtimeMs >= Date.parse(startedAt), `the runner did not write a fresh ${path}`);
	return readJson(path, path);
}

export function verifyInventory({ requiredPath, requiredSha256, vitestReport, playwrightReport, startedAt, root, baseSha, headSha }) {
	const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
	const text = readFileSync(requiredPath, 'utf8');
	requireInventory(digest(text) === requiredSha256, 'the required list changed after it was built');
	const required = parseJson(text, 'required list');
	const mergeBase = git('merge-base', baseSha, headSha).trim();
	const mapAt = (revision) => parseJson(git('show', `${revision}:${MAP_PATH}`), MAP_PATH);
	const approved = approvedChanges(mapAt(headSha), mapAt(mergeBase));
	const tracked = new Set(git('ls-files', '-z').split('\0'));
	const runs = {
		vitest: vitestRan(freshReport(vitestReport, startedAt), root),
		playwright: playwrightTests(freshReport(playwrightReport, startedAt), root)
	};
	return Object.entries(runs).flatMap(([runner, ran]) =>
		compareInventory({ required: required[runner], ran, approved, tracked }).map((problem) => `${runner}: ${problem}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try {
		const [command, ...args] = process.argv.slice(2);
		if (command === 'required') {
			const [baseRoot, vitestList, playwrightList, out] = args;
			console.log(writeRequired({ baseRoot: resolve(baseRoot), vitestList, playwrightList, out }));
		} else {
			requireInventory(command === 'verify', `unknown command ${command}`);
			const [requiredPath, vitestReport, playwrightReport, startPath] = args;
			const problems = verifyInventory({
				requiredPath, vitestReport, playwrightReport,
				requiredSha256: process.env.MEG_REQUIRED_SHA256,
				startedAt: readFileSync(startPath, 'utf8').trim(),
				root: process.cwd(), baseSha: process.env.MEG_BASE_SHA, headSha: process.env.MEG_HEAD_SHA
			});
			requireInventory(problems.length === 0, `\n${problems.join('\n')}`);
			console.info('Every required test ran exactly once and passed.');
		}
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
