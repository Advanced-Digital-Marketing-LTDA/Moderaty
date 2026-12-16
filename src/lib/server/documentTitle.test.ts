import { describe, expect, test } from 'vitest';
import { assertSingleTitle } from './documentTitle';

const doc = (head: string) => `<html><head>${head}</head><body></body></html>`;

describe('assertSingleTitle', () => {
	test('returns a document with one title unchanged', () => {
		const html = doc('<title>Pricing | Moderaty</title>');
		expect(assertSingleTitle(html)).toBe(html);
	});

	test('counts a title that carries attributes', () => {
		const html = doc('<title data-x="1">Moderaty</title>');
		expect(assertSingleTitle(html)).toBe(html);
	});

	test('fails loudly when the document has no title', () => {
		expect(() => assertSingleTitle(doc('<meta charset="utf-8" />'))).toThrow(/has 0 <title> elements/);
	});

	test('fails loudly when the document has two titles', () => {
		expect(() => assertSingleTitle(doc('<title>Pricing | Moderaty</title><title>Moderaty</title>'))).toThrow(
			/has 2 <title> elements/
		);
	});

	test('fails loudly when the document has three titles', () => {
		expect(() => assertSingleTitle(doc('<title>A</title><title>B</title><title>C</title>'))).toThrow(/has 3 <title> elements/);
	});

	test('ignores an inline SVG title in the body', () => {
		const html = '<html><head><title>Moderaty</title></head><body><svg><title>Logo</title></svg></body></html>';
		expect(assertSingleTitle(html)).toBe(html);
	});

	test('fails loudly on a document without a head end tag', () => {
		expect(() => assertSingleTitle('<title>Moderaty</title>')).toThrow(/no <\/head>/);
	});

	test('does not count elements whose name only starts with "title"', () => {
		const html = doc('<title>Moderaty</title><titlebar></titlebar>');
		expect(assertSingleTitle(html)).toBe(html);
	});
});
