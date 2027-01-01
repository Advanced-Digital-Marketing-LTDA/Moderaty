import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';
import { loadMigrationConfig, readJournal } from './migration-config.mjs';
import { temporaryFolders } from './test-fixtures/run-script.mjs';

const folder = temporaryFolders('migration-config');
const wordArb = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
const remoteArb = fc.tuple(fc.constantFrom('libsql', 'https', 'http', 'wss'), wordArb).map(([scheme, host]) => `${scheme}://${host}.example`);
const localArb = wordArb.map((name) => `file:${name}.db`);

afterEach(() => vi.restoreAllMocks());

/** Runs a step that may end the process; returns its exit code and what it printed. */
function refusal(step) {
	const exit = vi.spyOn(process, 'exit').mockImplementation((code) => { throw Object.assign(new Error('exited'), { code }); });
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	error.mockClear();
	try {
		return { value: step() };
	} catch (thrown) {
		if (thrown.message !== 'exited') throw thrown;
		return { code: thrown.code, printed: error.mock.calls.flat().join('\n') };
	} finally {
		exit.mockRestore();
	}
}

test('usable settings are passed on unchanged, and the journal is always inside the migration folder', () => {
	fc.assert(
		fc.property(fc.oneof(remoteArb, localArb), wordArb, fc.option(wordArb), (url, token, metaDir) => {
			const config = loadMigrationConfig({ argv: metaDir ? [metaDir] : [], env: { TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: token } });
			expect(config).toMatchObject({ url, authToken: token, journalPath: join(config.metaDir, '_journal.json') });
			if (metaDir) expect(config.metaDir).toBe(metaDir);
			else expect(readJournal(config.journalPath).entries.length).toBeGreaterThan(0);
		})
	);
});

test('only a local database needs no token', () => {
	fc.assert(
		fc.property(fc.oneof(remoteArb, localArb), wordArb, fc.constantFrom({}, { TURSO_AUTH_TOKEN: '' }), (url, scriptName, noToken) => {
			const result = refusal(() => loadMigrationConfig({ argv: [], env: { TURSO_DATABASE_URL: url, ...noToken }, scriptName }));
			if (url.startsWith('file:')) expect(result.value).toMatchObject({ url });
			else {
				expect(result.code).toBe(1);
				expect(result.printed).toContain(scriptName);
				expect(result.printed).toContain('TURSO_AUTH_TOKEN');
			}
		})
	);
});

test('a missing database address and extra arguments stop the script and say which', () => {
	fc.assert(
		fc.property(fc.array(wordArb, { minLength: 2, maxLength: 4 }), remoteArb, wordArb, wordArb, fc.constantFrom({}, { TURSO_DATABASE_URL: '' }), (argv, url, token, scriptName, noUrl) => {
			const extra = refusal(() => loadMigrationConfig({ argv, env: { TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: token }, scriptName }));
			expect(extra.code).toBe(1);
			expect(extra.printed).toContain(`${scriptName}.mjs [meta-dir]`);
			const missing = refusal(() => loadMigrationConfig({ argv: argv.slice(0, 1), env: { ...noUrl, TURSO_AUTH_TOKEN: token }, scriptName }));
			expect(missing.code).toBe(1);
			expect(missing.printed).toContain(scriptName);
			expect(missing.printed).toContain('TURSO_DATABASE_URL');
		})
	);
});

test('a journal is read as written; a missing or damaged one stops the script and names the file', () => {
	fc.assert(
		fc.property(fc.jsonValue(), wordArb, (journal, scriptName) => {
			const path = join(folder(), '_journal.json');
			const missing = refusal(() => readJournal(path, scriptName));
			writeFileSync(path, JSON.stringify(journal));
			expect(JSON.stringify(readJournal(path, scriptName))).toBe(JSON.stringify(journal));
			writeFileSync(path, `{${JSON.stringify(journal)}`);
			const damaged = refusal(() => readJournal(path, scriptName));
			for (const stopped of [missing, damaged]) {
				expect(stopped.code).toBe(1);
				expect(stopped.printed).toContain(scriptName);
				expect(stopped.printed).toContain(path);
			}
			// The two causes need different repairs.
			expect(missing.printed).not.toBe(damaged.printed);
		}),
		{ numRuns: 100 }
	);
});
