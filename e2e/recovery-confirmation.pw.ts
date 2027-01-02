import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import fc from 'fast-check';
import { compile } from 'svelte/compiler';
import { test, expect } from '@playwright/test';

const root = join(import.meta.dirname, '..');
type Row = { id: string; text: string; restoreIntentId: number | null };

/** The log page as the browser runs it, with its data in the test's hands and no auto refresh of its own. */
async function bundle() {
	const built = await build({
		entryPoints: [join(root, 'scripts/browser-recovery-fixture/entry.js')], write: false,
		bundle: true, format: 'iife', platform: 'browser', conditions: ['browser'],
		nodePaths: [join(root, 'node_modules')], define: { 'process.env.NODE_ENV': '"development"' },
		plugins: [{ name: 'svelte-browser-fixture', setup(builder) {
			builder.onResolve({ filter: /^\$lib\// }, ({ path }) => path === '$lib/auto-refresh.svelte'
				? { path: 'auto-refresh', namespace: 'fixture' }
				: { path: join(root, 'src/lib', path.slice(5) + (path === '$lib/relative-time' ? '.ts' : '')) });
			builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export function autoRefresh() {}', loader: 'js' }));
			builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({
				contents: compile(await readFile(path, 'utf8'), { filename: path, generate: 'client', dev: true }).js.code,
				loader: 'js', resolveDir: dirname(path)
			}));
		} }]
	});
	const [output] = built.outputFiles;
	if (!output) throw new Error('the fixture did not build');
	return output.text;
}

const rowsArb = fc.uniqueArray(fc.record({ id: fc.constantFrom('a', 'b', 'c'), restoreIntentId: fc.constantFrom(null, 7, 8) }), { selector: (row) => row.id, maxLength: 3 });
const stepsArb = fc.array(fc.record({ rows: rowsArb, check: fc.nat() }), { minLength: 2, maxLength: 8 });

test('a recovery confirmation stays with its comment and binding through any refresh, and with nothing else', async ({ page }) => {
	test.setTimeout(600_000);
	const script = await bundle();
	await fc.assert(
		fc.asyncProperty(stepsArb, async (steps) => {
			await page.goto('about:blank');
			await page.setContent('<div id="app"></div>');
			await page.addScriptTag({ content: script });
			const boxes = page.locator('input[name=confirmRestore]');
			const ticked = new Set<string>();
			for (const { rows, check } of steps) {
				await page.evaluate((next: Row[]) => (window as typeof window & { updateRecovery(rows: Row[]): void }).updateRecovery(next), rows.map((row) => ({ ...row, text: row.id.toUpperCase() })));
				const keys = rows.map((row) => `${row.id} ${row.restoreIntentId}`);
				// A row that left the list, or came back bound differently, starts unconfirmed.
				for (const key of ticked) if (!keys.includes(key)) ticked.delete(key);
				await expect(boxes).toHaveCount(rows.length);
				expect(await boxes.evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).checked))).toEqual(keys.map((key) => ticked.has(key)));
				if (rows.length) {
					await boxes.nth(check % rows.length).check();
					ticked.add(keys[check % rows.length]!);
				}
			}
		}),
		{ numRuns: 100 }
	);
});
