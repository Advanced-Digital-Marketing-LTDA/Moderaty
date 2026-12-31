import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { parse } from 'svelte/compiler';
import { transpileModule } from 'typescript';
import { expect, test, vi } from 'vitest';

import '$lib/server/testarbitraries';

// Exercise the page's actual callback: SSR rendering does not run enhance.
function submissionState(source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8')) {
	const script = parse(source).instance;
	if (!script) throw new Error('Usage page script was not found');
	const handler = script.content.body.find(
		(node: { type: string; id?: { name: string } }) =>
			node.type === 'FunctionDeclaration' && node.id?.name === 'submitting'
	);
	if (!handler) throw new Error('Usage submission handler was not found');
	const { outputText } = transpileModule(source.slice(handler.start, handler.end), {});
	return new Function(`let pending = false; let enableTopup; ${outputText}; return {
		submitting, set enableTopup(value) { enableTopup = value; }, get enableTopup() { return enableTopup; }, get pending() { return pending; }
	};`)() as {
		submitting: () => (args: { update: () => Promise<void> }) => Promise<void>;
		pending: boolean;
		enableTopup: boolean | undefined;
	};
}

test('each submission shows pending only until its update starts, and drops the checkbox override before the form resets', async () => {
	// An update can finish, or never settle: an external redirect leaves it pending in the back/forward cache.
	await fc.assert(
		fc.asyncProperty(fc.array(fc.record({ redirects: fc.boolean(), override: fc.option(fc.boolean(), { nil: undefined }) }), { minLength: 1, maxLength: 6 }), async (submissions) => {
			const state = submissionState();
			for (const { redirects, override } of submissions) {
				state.enableTopup = override;
				const callback = state.submitting();
				expect(state.pending).toBe(true);
				const update = vi.fn(() => {
					expect(state.enableTopup).toBeUndefined();
					return redirects ? new Promise<void>(() => {}) : Promise.resolve();
				});
				const done = callback({ update });
				expect(update).toHaveBeenCalledOnce();
				expect(state.pending).toBe(false);
				if (!redirects) await done;
				expect(state.enableTopup).toBeUndefined();
			}
		})
	);
});
