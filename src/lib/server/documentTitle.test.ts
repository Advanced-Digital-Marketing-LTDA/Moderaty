import fc from 'fast-check';
import { expect, test } from 'vitest';
import { assertSingleTitle } from './documentTitle';
import './testarbitraries';

const nameArb = fc.stringMatching(/^[A-Za-z0-9 |.]{0,20}$/);
const titleArb = fc.tuple(fc.constantFrom('', ' data-x="1"', '\n\tlang="en"'), nameArb).map(([attributes, name]) => `<title${attributes}>${name}</title>`);
// Head content that is no title, though some of it looks like one.
const otherArb = fc.constantFrom('<meta charset="utf-8" />', '<titlebar></titlebar>', '<title-x>a</title-x>', '<meta name="title" content="title" />', '\n');
const headArb = fc
	.tuple(fc.array(titleArb, { maxLength: 4 }), fc.array(otherArb, { maxLength: 4 }))
	.chain(([titles, others]) => fc.shuffledSubarray([...titles, ...others], { minLength: titles.length + others.length }).map((parts) => ({ head: parts.join(''), titles: titles.length })));
// Titles in the body name inline pictures, so they never count.
const bodyArb = fc.array(titleArb.map((title) => `<svg>${title}</svg>`), { maxLength: 3 }).map((parts) => parts.join(''));

test('a page is served unchanged when its head has exactly one title, and otherwise the error says how many it has', () => {
	fc.assert(
		fc.property(headArb, bodyArb, ({ head, titles }, body) => {
			const html = `<html><head>${head}</head><body>${body}</body></html>`;
			if (titles === 1) expect(assertSingleTitle(html)).toBe(html);
			else expect(() => assertSingleTitle(html)).toThrow(new RegExp(`\\b${titles} <title>`));
		})
	);
});

test('a page whose head never ends is refused, whatever titles it has', () => {
	fc.assert(
		fc.property(headArb, bodyArb, ({ head }, body) => {
			expect(() => assertSingleTitle(`<html><head>${head}<body>${body}</body></html>`)).toThrow(/no <\/head>/);
		})
	);
});
