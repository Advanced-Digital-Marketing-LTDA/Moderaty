import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { resolveCommit, writeCommitMarker } from './write-commit-marker.mjs';
import { runNode, temporaryFolders } from './test-fixtures/run-script.mjs';

const folder = temporaryFolders('moderaty-marker');
const shaArb = fc.stringMatching(/^[0-9a-f]{40}$/);
const branchArb = fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}(\/[a-z0-9_-]{1,8}){0,2}$/);
const SOURCES = ['SOURCE_COMMIT_SHA', 'SOURCE_COMMIT', 'COMMIT_REF'];

function write(path, text) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

/** Makes a repository whose .git is a folder, or a file that points at a worktree's folder. */
function repository({ worktree, branch, loose, packed, head }) {
	const root = folder();
	const common = worktree ? join(root, 'elsewhere/git') : join(root, '.git');
	const gitDir = worktree ? join(common, 'worktrees/one') : common;
	if (worktree) {
		write(join(root, '.git'), `gitdir: ${worktree === 'relative' ? 'elsewhere/git/worktrees/one' : gitDir}\n`);
		write(join(gitDir, 'commondir'), '../..\n');
	}
	write(join(gitDir, 'HEAD'), `${head ?? `ref: refs/heads/${branch}`}\n`);
	if (loose) write(join(common, 'refs/heads', branch), `${loose}\n`);
	if (packed) write(join(common, 'packed-refs'), ['# pack-refs with: peeled fully-peeled sorted', ...packed.map(([name, sha]) => `${sha} refs/heads/${name}`), ''].join('\n'));
	return root;
}

const worktreeArb = fc.constantFrom(false, 'absolute', 'relative');

test('the deploy platform names the commit, in a fixed order, and the repository only when none does', () => {
	fc.assert(
		fc.property(fc.uniqueArray(shaArb, { minLength: 4, maxLength: 4 }), fc.subarray(SOURCES), fc.subarray(SOURCES), (shas, set, blank) => {
			const root = repository({ worktree: false, head: shas[3] });
			const env = { ...Object.fromEntries(blank.map((name) => [name, ''])), ...Object.fromEntries(set.map((name) => [name, shas[SOURCES.indexOf(name)]])) };
			const named = SOURCES.findIndex((name) => set.includes(name));
			expect(resolveCommit(env, root)).toBe(shas[named === -1 ? 3 : named]);
		})
	);
});

test('the checked-out commit is found in a plain repository and in a worktree, loose, packed or detached', () => {
	fc.assert(
		fc.property(worktreeArb, fc.uniqueArray(branchArb, { minLength: 2, maxLength: 4, selector: (name) => name.split('/')[0] }), fc.uniqueArray(shaArb, { minLength: 5, maxLength: 5 }), (worktree, [branch, ...others], [sha, old, ...rest]) => {
			const neighbours = others.map((name, i) => [name, rest[i]]);
			const find = (repo) => resolveCommit({}, repository({ worktree, branch, ...repo }));
			expect(find({ head: sha, packed: neighbours })).toBe(sha);
			expect(find({ loose: sha, packed: [...neighbours, [branch, old]] })).toBe(sha);
			expect(find({ packed: [...neighbours, [branch, sha]] })).toBe(sha);
			expect(find({ packed: [[branch, sha], ...neighbours] })).toBe(sha);
			expect(find({ loose: sha.slice(1), packed: [[branch, sha]] })).toBe(sha);
		}),
		{ numRuns: 100 }
	);
});

test('an unreadable repository gives "unknown", never a part of a commit or another branch', () => {
	fc.assert(
		fc.property(worktreeArb, branchArb, branchArb, shaArb, fc.integer({ min: 0, max: 39 }), fc.stringMatching(/^[g-z ]{1,8}$/), (worktree, branch, drawn, sha, length, junk) => {
			const other = drawn === branch ? `${drawn}-other` : drawn;
			const broken = [
				repository({ worktree, branch }),
				repository({ worktree, branch, packed: [[other, sha], [`${branch}x`, sha]] }),
				repository({ worktree, branch, loose: sha.slice(0, length) + junk }),
				repository({ worktree, head: sha.slice(0, length) }),
				repository({ worktree, head: sha + junk.trim() + 'z' }),
				repository({ worktree, head: `z${sha}` }),
				folder()
			];
			const noPointer = folder();
			write(join(noPointer, '.git'), `${junk}\n`);
			for (const root of [...broken, noPointer]) expect(resolveCommit({}, root)).toBe('unknown');
		}),
		{ numRuns: 100 }
	);
});

test('the marker holds exactly the commit, whatever was there before', () => {
	fc.assert(
		fc.property(shaArb, shaArb, fc.array(fc.stringMatching(/^[a-z]{1,6}$/), { maxLength: 3 }), (before, commit, path) => {
			const target = join(folder(), ...path);
			for (const sha of [before, commit]) {
				writeCommitMarker(target, sha);
				expect(readFileSync(join(target, '__moderaty_commit.txt'), 'utf8')).toBe(sha);
			}
		}),
		{ numRuns: 100 }
	);
});

test('the build step writes the marker into the static folder beside scripts/, from any working folder', async () => {
	const root = folder();
	const script = join(root, 'scripts/write-commit-marker.mjs');
	mkdirSync(join(root, 'scripts'));
	copyFileSync(fileURLToPath(new URL('./write-commit-marker.mjs', import.meta.url)), script);
	await fc.assert(
		fc.asyncProperty(shaArb, async (sha) => {
			const run = await runNode([script], { cwd: folder(), env: { SOURCE_COMMIT_SHA: sha } });
			expect(run, run.output).toMatchObject({ code: 0 });
			expect(readFileSync(join(root, 'static/__moderaty_commit.txt'), 'utf8')).toBe(sha);
		}),
		{ numRuns: 100 }
	);
});
