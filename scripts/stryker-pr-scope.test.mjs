// The scope filter must mirror the mutate globs in stryker.config.json:
// passing --mutate on the CLI OVERRIDES the config, so any file the filter
// lets through gets mutated even if the config excludes it (PR #103 review).

import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { scopeFromChangedFiles } from './stryker-pr-scope.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('./stryker-pr-scope.mjs', import.meta.url));

const nameArb = fc.stringMatching(/^[a-z]{1,6}$/);
const folderArb = fc.array(nameArb, { maxLength: 3 }).map((parts) => parts.map((part) => `${part}/`).join(''));
const fileIn = (root, endings) => fc.tuple(folderArb, nameArb, fc.constantFrom(...endings)).map(([folder, name, ending]) => `${root}${folder}${name}${ending}`);
const keptArb = fileIn('src/', ['.ts', '.server.ts', '.svelte.ts']);
const testFileArb = fileIn('src/', ['.test.ts', '.server.test.ts']);
const outsideArb = fc.oneof(fileIn('src/', ['.css', '.svelte', '.js', '.json']), fileIn('scripts/', ['.ts', '.mjs']), fileIn('', ['.md', '.yml']), fileIn('e2e/', ['.ts']));
const diffArb = fc.uniqueArray(fc.oneof(keptArb.map((file) => ({ file, kept: true })), fc.oneof(testFileArb, outsideArb).map((file) => ({ file, kept: false }))), { maxLength: 8, selector: ({ file }) => file });
/** A diff as git lists it: sorted by path, and never a file that is also another file's folder. */
const committedArb = diffArb.map((diff) => diff.toSorted((a, b) => (a.file < b.file ? -1 : 1)));
const expected = (diff) => diff.filter(({ kept }) => kept).map(({ file }) => file).join(',');

/** A repository whose last commit changes exactly the files of the diff. */
async function withRepository(diff, use) {
	const root = mkdtempSync(join(tmpdir(), 'mt-diff-'));
	const git = (...args) => execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
	try {
		await git('init', '-q');
		await git('commit', '-q', '--allow-empty', '-m', 'base');
		for (const { file } of diff) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), file);
		}
		await git('add', '-A');
		await git('commit', '-q', '--allow-empty', '-m', 'change');
		await use(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe('scopeFromChangedFiles', () => {
it('keeps production TypeScript under src', () => {
		fc.assert(
			fc.property(fc.array(keptArb, { minLength: 1, maxLength: 5 }), (files) => {
				expect(scopeFromChangedFiles(files)).toBe(files.join(','));
			})
		);
	});

it('drops test files anywhere under src', () => {
		fc.assert(
			fc.property(testFileArb, (file) => {
				expect(scopeFromChangedFiles([file])).toBe('');
			})
		);
	});

it('drops the dev-seed helper and the static legal page loaders', () => {
		const excluded = ['src/lib/server/testuser.ts', 'src/routes/terms/+page.ts', 'src/routes/privacy/+page.ts', 'src/routes/dpa/+page.ts'];
		fc.assert(
			fc.property(fc.constantFrom(...excluded), keptArb, (file, kept) => {
				expect(scopeFromChangedFiles([file, kept])).toBe(kept);
			})
		);
	});

it('drops the SSR-untestable $effect wrapper', () => {
		fc.assert(
			fc.property(keptArb, (kept) => {
				expect(scopeFromChangedFiles(['src/lib/auto-refresh.svelte.ts', kept])).toBe(kept);
			})
		);
	});

it('drops files outside src and non-TypeScript files', () => {
		fc.assert(
			fc.property(outsideArb, (file) => {
				expect(scopeFromChangedFiles([file])).toBe('');
			})
		);
	});

it('joins a mixed diff into a comma-separated scope', () => {
		fc.assert(
			fc.property(diffArb, (diff) => {
				expect(scopeFromChangedFiles(diff.map(({ file }) => file))).toBe(diff.filter(({ kept }) => kept).map(({ file }) => file).join(','));
			})
		);
	});

it('returns an empty scope for empty or fully-filtered diffs', () => {
		fc.assert(
			fc.property(fc.array(fc.oneof(testFileArb, outsideArb), { maxLength: 6 }), (files) => {
				expect(scopeFromChangedFiles(files)).toBe('');
			})
		);
	});
});

describe('CLI entry point', () => {
it('prints the scope when invoked with a relative path, as documented', async () => {
		await fc.assert(
			fc.asyncProperty(committedArb, async (diff) => {
				await withRepository(diff, async (root) => {
					copyFileSync(SCRIPT, join(root, 'scope.mjs'));
					const { stdout } = await execFileAsync('node', ['scope.mjs', 'HEAD~1'], { cwd: root });
					expect(stdout).toBe(`${expected(diff)}\n`);
				});
			})
		);
	}, 180_000);

it('prints the scope even when its own path breaks naive URL construction', async () => {
		// PR #103 review: the entry-point check compared import.meta.url against
		// new URL(`file://${process.argv[1]}`) — a path containing '#' makes that
		// URL parse the rest as a fragment, so the comparison failed and the
		// script silently printed nothing.
		await fc.assert(
			fc.asyncProperty(committedArb, fc.stringMatching(/^[a-z#? %]{0,6}$/), async (diff, tail) => {
				const dir = mkdtempSync(join(tmpdir(), `mt-scope-#${tail}`));
				try {
					const scriptPath = join(dir, 'stryker-pr-scope.mjs');
					copyFileSync(SCRIPT, scriptPath);
					await withRepository(diff, async (root) => {
						const { stdout } = await execFileAsync('node', [scriptPath, 'HEAD~1'], { cwd: root });
						expect(stdout).toBe(`${expected(diff)}\n`);
					});
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			})
		);
	}, 180_000);
});
