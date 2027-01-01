import { spawnSync } from 'node:child_process';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { forbiddenPushReason } from './block-forbidden-push.mjs';

const options = fc
	.array(fc.constantFrom('-C ../repo', '-c core.x=1', '--no-pager', '--git-dir /tmp/repo', '--git-dir=.git', '--work-tree .'), { maxLength: 3 })
	.map(list => ['git', ...list].join(' '));
// Names that only contain "main" are ordinary branches.
const branch = fc.constantFrom('dev', 'claude/project-thread-tc7jie', 'feature/maintain-docs', 'mainline-notes', 'fix/domain');
const remote = fc.constantFrom('', ' origin', ' -u origin');
const target = fc.oneof(branch, branch.map(name => `HEAD:${name}`));
const main = fc.constantFrom('main', 'HEAD:main', 'HEAD:refs/heads/main');
const forced = fc.oneof(
	fc.tuple(options, fc.constantFrom(' --force', ' --force-with-lease', ' -f', ' -uf'), remote, fc.option(target, { nil: '' }))
		.map(([git, force, where, ref]) => `${git} push${force}${where}${ref && ` ${ref}`}`),
	fc.tuple(options, branch).map(([git, name]) => `${git} push origin +${name}`)
);
const toMain = fc.tuple(options, main).map(([git, ref]) => `${git} push origin ${ref}`);
const forbidden = fc.oneof(forced, toMain);
const harmless = fc.oneof(
	fc.tuple(options, fc.constantFrom('status', 'log --oneline main', 'checkout -f main', 'commit -m "never push --force"')).map(([git, rest]) => `${git} ${rest}`),
	fc.tuple(options, target).map(([git, ref]) => `${git} push origin ${ref}`)
);
const ordinaryPush = fc.tuple(options, remote, fc.option(target, { nil: '' })).map(([git, where, ref]) => `${git} push${where}${ref && ` ${ref}`}`);
const script = fc.array(harmless, { maxLength: 2 });
const lines = (before, command, after) => [...before, command, ...after].join('\n');

describe('forbiddenPushReason', () => {
	test('blocks every force push and push to main, whatever the git options and surrounding script', () => {
		fc.assert(fc.property(script, forbidden, script, (before, command, after) => {
			expect(forbiddenPushReason(lines(before, command, after))).not.toBeNull();
		}), { numRuns: 500 });
	});

	test('allows ordinary pushes and other git commands', () => {
		fc.assert(fc.property(script, fc.oneof(harmless, ordinaryPush), script, (before, command, after) => {
			expect(forbiddenPushReason(lines(before, command, after))).toBeNull();
		}), { numRuns: 500 });
	});

	test('a non-string command throws instead of passing', () => {
		fc.assert(fc.property(fc.anything().filter(value => typeof value !== 'string'), command => {
			expect(() => forbiddenPushReason(command)).toThrow(/no string/);
		}));
	});
});

describe('hook process', () => {
	const hook = new URL('./block-forbidden-push.mjs', import.meta.url).pathname;
	const run = input => spawnSync(process.execPath, [hook], { input, encoding: 'utf8' });
	const bash = command => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });

	test('exits 2 with a reason for a forbidden push', () => {
		const refused = fc.oneof(
			forced.map(command => [command, /Blocked: git push --force is forbidden/]),
			toMain.map(command => [command, /Blocked: pushing to main is forbidden/])
		);
		fc.assert(fc.property(refused, ([command, reason]) => {
			const result = run(bash(command));
			expect(result.status).toBe(2);
			expect(result.stderr).toMatch(reason);
		}));
	}, 60_000);

	test('exits 0 for an allowed command and for non-Bash tools', () => {
		fc.assert(fc.property(harmless, forbidden, fc.constantFrom('Read', 'Edit', 'Write'), (allowed, refused, tool) => {
			expect(run(bash(allowed)).status).toBe(0);
			expect(run(JSON.stringify({ tool_name: tool, tool_input: { command: refused } })).status).toBe(0);
		}));
	}, 60_000);

	test('malformed input blocks loudly', () => {
		const notJson = fc.string().filter(text => {
			try { JSON.parse(text); return false; } catch { return true; }
		});
		fc.assert(fc.property(notJson, input => {
			const result = run(input);
			expect(result.status).toBe(2);
			expect(result.stderr).toMatch(/could not read hook input/);
		}));
	}, 60_000);
});
