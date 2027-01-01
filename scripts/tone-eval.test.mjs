import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { beforeEach, afterEach, expect, test, vi } from 'vitest';
import '../src/lib/server/testarbitraries';
import { temporaryFolders } from './test-fixtures/run-script.mjs';
import { loadEnvIfPresent } from './tone-eval.mjs';

const folder = temporaryFolders('tone-eval');
const PREFIX = 'TONE_EVAL_TEST_';
const loaded = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith(PREFIX)));
const forget = () => Object.keys(loaded()).forEach((name) => {
	delete process.env[name];
});

beforeEach(() => void vi.spyOn(console, 'log').mockImplementation(() => {}));
afterEach(() => {
	forget();
	vi.restoreAllMocks();
});

const nameArb = fc.stringMatching(/^[A-Z]{1,8}$/).map((name) => PREFIX + name);
/** One value as an operator may write it: bare, or quoted so that it can hold a # and outer spaces. */
const entryArb = fc.record({
	name: nameArb,
	written: fc.oneof(
		fc.stringMatching(/^sk-[A-Za-z0-9_-]{0,20}$/).map((value) => ({ value, text: value })),
		fc.stringMatching(/^ ?sk-[A-Za-z0-9 #_-]{0,20}$/).map((value) => ({ value, text: `"${value}"` }))
	),
	after: fc.constantFrom('', '  ', ' # a note', '   # sk-old')
});

test('an .env file adds exactly the values written in it and never replaces one already set', () => {
	fc.assert(
		fc.property(fc.uniqueArray(entryArb, { selector: (entry) => entry.name, maxLength: 5 }), fc.dictionary(nameArb, fc.stringMatching(/^set-[a-z]{1,5}$/), { maxKeys: 2 }), (entries, already) => {
			forget();
			Object.assign(process.env, already);
			const directory = folder();
			writeFileSync(join(directory, '.env'), entries.map(({ name, written, after }) => `${name}=${written.text}${after}\n`).join(''));
			expect(loadEnvIfPresent(directory)).toBe(true);
			expect(loaded()).toEqual({ ...Object.fromEntries(entries.map(({ name, written }) => [name, written.value])), ...already });
		})
	);
});

test('without an .env file the environment stays as it is', () => {
	fc.assert(
		fc.property(fc.dictionary(nameArb, fc.stringMatching(/^set-[a-z]{1,5}$/), { maxKeys: 3 }), (already) => {
			forget();
			Object.assign(process.env, already);
			expect(loadEnvIfPresent(folder())).toBe(false);
			expect(loaded()).toEqual(already);
		})
	);
});
