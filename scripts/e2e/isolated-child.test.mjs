import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import '../../src/lib/server/testarbitraries';
import { runNode, temporaryFolders } from '../test-fixtures/run-script.mjs';

const folder = temporaryFolders('isolated-child');
const HELPER = new URL('../../e2e/support/isolated-child.mjs', import.meta.url).href;
const PRELOAD = { '--import': 'mjs', '--require': 'cjs' };

test('a fixture process gets its own environment and none of the hooks its parent was started with', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uniqueArray(fc.constantFrom(...Object.keys(PRELOAD)), { maxLength: 2 }),
			fc.dictionary(fc.stringMatching(/^FIXTURE_[A-Z]{1,8}$/), fc.stringMatching(/^[a-z0-9 ]{0,12}$/), { maxKeys: 3 }),
			async (hooks, env) => {
				const cwd = folder();
				for (const extension of Object.values(PRELOAD)) writeFileSync(join(cwd, `preload.${extension}`), `process.env.POISON_${extension.toUpperCase()} = 'yes';\n`);
				writeFileSync(join(cwd, 'child.mjs'), 'process.send({ hooks: process.execArgv, env: process.env });\n');
				writeFileSync(
					join(cwd, 'parent.mjs'),
					`import { forkIsolated } from ${JSON.stringify(HELPER)};
					const child = forkIsolated('./child.mjs', { env: JSON.parse(process.argv[2]), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
					child.on('message', (message) => process.stdout.write(JSON.stringify({ ...message, poisoned: Object.keys(process.env).filter((name) => name.startsWith('POISON_')).length })));\n`
				);
				const result = await runNode([...hooks.flatMap((flag) => [flag, `./preload.${PRELOAD[flag]}`]), './parent.mjs', JSON.stringify(env)], { cwd });
				expect(result.code, result.stderr).toBe(0);
				const child = JSON.parse(result.stdout);
				// The hooks did run in the parent, so their absence below means something.
				expect(child.poisoned).toBe(hooks.length);
				expect(child.hooks).toEqual([]);
				expect(Object.keys(child.env).filter((name) => name.startsWith('POISON_'))).toEqual([]);
				expect(Object.fromEntries(Object.entries(child.env).filter(([name]) => name.startsWith('FIXTURE_')))).toEqual(env);
			}
		),
		{ numRuns: 100 }
	);
}, 60_000);
