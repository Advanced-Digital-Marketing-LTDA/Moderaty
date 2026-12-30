import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { ScriptTarget, transpileModule } from 'typescript';
import { expect, test } from 'vitest';

const source = readFileSync(new URL('./ArticleContents.svelte', import.meta.url), 'utf8');
const script = source.match(/<script lang="ts">(.*?)<\/script>/s)?.[1];
if (!script) throw new Error('Article contents script was not found');
const { outputText } = transpileModule(script, { compilerOptions: { target: ScriptTarget.ESNext } });

type Page = { height: number; documentHeight: number; tops: (number | null)[] };

/** Runs the real effect against a page whose headings sit at `tops` (null: not on the page). */
function track({ height, documentHeight, tops }: Page) {
	const headings = tops.map((_, i) => ({ id: `h${i}`, title: `h${i}` }));
	const listeners = new Map<string, () => void>();
	let frame: (() => void) | undefined;
	let cleanup: (() => void) | undefined;
	const window = {
		innerHeight: height,
		scrollY: 0,
		addEventListener: (event: string, callback: () => void) => listeners.set(event, callback),
		removeEventListener: (event: string) => listeners.delete(event)
	};
	const document = {
		documentElement: { scrollHeight: documentHeight },
		getElementById: (id: string) => {
			const top = tops[Number(id.slice(1))];
			return top === null ? null : { getBoundingClientRect: () => ({ top: top - window.scrollY }) };
		}
	};
	const state = new Function('window', 'document', '$props', '$state', '$effect', 'requestAnimationFrame', 'cancelAnimationFrame',
		`${outputText}\nreturn { get activeId() { return activeId; } };`
	)(window, document, () => ({ headings }), (value: unknown) => value,
		(effect: () => () => void) => { cleanup = effect(); },
		(callback: () => void) => { frame = callback; return 1; },
		() => { frame = undefined; }
	) as { readonly activeId: string };
	const paint = () => {
		const pending = frame;
		frame = undefined;
		pending?.();
	};
	return { state, window, listeners, paint, pending: () => frame, cleanup: () => cleanup!() };
}

/** The last heading that has passed under the header, or the last one of all once the page cannot scroll further. */
function current({ height, documentHeight, tops }: Page, scrollY: number) {
	const atBottom = scrollY > 0 && scrollY + height >= documentHeight - 1;
	const passed = tops.map((top, i) => ({ top, id: `h${i}` })).filter((one) => one.top !== null && (atBottom || one.top - scrollY <= 112));
	return passed.at(-1)?.id ?? '';
}

const page: fc.Arbitrary<Page> = fc.record({
	height: fc.integer({ min: 200, max: 2000 }),
	extra: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 5000 })),
	tops: fc.array(fc.option(fc.integer({ min: 0, max: 6000 }), { freq: 6 }), { minLength: 1, maxLength: 6 })
}).map(({ height, extra, tops }) => ({ height, documentHeight: height + extra, tops: tops.toSorted((a, b) => (a ?? 0) - (b ?? 0)) }));

/** Somewhere on the page, often right at a heading's threshold or at the bottom. */
const positions = (on: Page) => {
	const limit = on.documentHeight - on.height;
	const edges = [0, limit, limit - 0.5, limit - 1, limit - 2, ...on.tops.flatMap((top) => (top === null ? [] : [top - 113, top - 112, top - 111]))];
	return fc.array(fc.tuple(fc.oneof(fc.constantFrom(...edges), fc.integer({ min: 0, max: limit })), fc.constantFrom('scroll', 'resize', 'hashchange')), { minLength: 1, maxLength: 6 });
};

test('the contents list follows the section being read, on load and after every scroll, resize or jump', () => {
	fc.assert(
		fc.property(page.chain((on) => fc.tuple(fc.constant(on), positions(on))), ([on, moves]) => {
			const contents = track(on);
			expect(contents.state.activeId).toBe(current(on, 0));
			for (const [at, event] of moves) {
				contents.window.scrollY = Math.max(0, at);
				contents.listeners.get(event)!();
				contents.paint();
				expect(contents.state.activeId).toBe(current(on, contents.window.scrollY));
			}
			// Leaving the article removes every listener and drops the update still queued.
			contents.listeners.get('scroll')!();
			contents.cleanup();
			expect(contents.listeners.size).toBe(0);
			expect(contents.pending()).toBeUndefined();
		}),
		{ numRuns: 500 }
	);
});
