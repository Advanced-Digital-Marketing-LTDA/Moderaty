import * as fc from 'fast-check';
import { expect, test } from 'vitest';

import { readingText, visibleText, withoutHtmlComments } from './article-text';

const text = fc.stringMatching(/^[a-z .,$]{0,12}$/);
const words = (html: string) => html.split(/\s+/).filter(Boolean);
const element = fc.tuple(fc.constantFrom('p', 'b', 'dd'), text).map(([tag, inner]) => ({ html: `<${tag} class="x">${inner}</${tag}>`, inner }));

test('visible text is the text between the tags, with tags separating words', () => {
	fc.assert(
		fc.property(fc.array(element), text, (elements, tail) => {
			const html = elements.map(({ html }) => html).join('') + tail;
			expect(words(visibleText(html))).toEqual(words([...elements.map(({ inner }) => inner), tail].join(' ')));
		})
	);
});

test('reading text leaves out the contents menus and keeps the rest of the article', () => {
	const part = fc.stringMatching(/^[a-z ]{0,12}$/);
	fc.assert(
		fc.property(part, part, part, part, (before, rail, mobile, after) => {
			const menus = `<aside class="contents-rail x"><p>${rail}</p></aside><details><summary>${mobile}</summary>${mobile}</details>`;
			const around = `<p>${before}</p><p>${after}</p>`;
			expect(words(readingText(`<p>${before}</p>${menus}<p>${after}</p>`))).toEqual(words(visibleText(around)));
			expect(readingText(around)).toBe(visibleText(around));
		})
	);
	expect(() => readingText('<aside class="contents-rail">')).toThrow(/disclosure/i);
});

test('comments are removed, even ones that only appear once another is gone, and an open one fails', () => {
	const markup = fc.stringMatching(/^[a-z<>!\-/ ]{0,20}$/).filter((part) => !part.includes('<!--'));
	// Markup that does not end in the start of a comment opener, which would join the comment after it.
	const closed = markup.map((part) => part.replace(/(?:<(?:!-?)?)+$/, ''));
	const comment = fc.stringMatching(/^[a-z ]{0,8}$/).map((inner) => `<!--${inner}-->`);
	// A stray "-->" in the text closes nothing.
	const plain = fc.stringMatching(/^([a-z ]|-->){0,8}$/);
	fc.assert(
		fc.property(fc.array(fc.tuple(plain, comment)), plain, (pairs, tail) => {
			expect(withoutHtmlComments(pairs.flat().join('') + tail)).toBe(pairs.map(([kept]) => kept).join('') + tail);
		})
	);
	fc.assert(
		fc.property(closed, comment, fc.stringMatching(/^[a-z ]{0,8}$/), (before, inner, after) => {
			// Removing the inner comment assembles an outer one.
			const nested = `${before}<!${inner}-- ${after} -->`;
			expect(withoutHtmlComments(nested)).toBe(before);
		})
	);
	fc.assert(
		fc.property(plain, fc.stringMatching(/^[a-z ]{0,8}$/), (before, after) => {
			expect(() => withoutHtmlComments(`${before}<!--${after}`)).toThrow(/unterminated/i);
		})
	);
});
