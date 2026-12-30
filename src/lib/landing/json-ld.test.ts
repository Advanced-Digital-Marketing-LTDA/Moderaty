import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { jsonLd } from './json-ld';

const OPEN = '<script type="application/ld+json">';
const CLOSE = '</' + 'script>';
// Strings that try to end the script element or open an HTML comment.
const text = fc.array(fc.oneof(fc.string(), fc.constantFrom('<', '</script>', '<script>', '<!--', '-->', '\\u003c')), { maxLength: 4 }).map((parts) => parts.join(''));

test('no value can leave its script block, and the data survives exactly', () => {
	fc.assert(
		fc.property(fc.dictionary(text, fc.oneof(text, fc.integer(), fc.array(text))), (data) => {
			const out = jsonLd(data);
			expect(out.startsWith(OPEN)).toBe(true);
			expect(out.endsWith(CLOSE)).toBe(true);
			const json = out.slice(OPEN.length, -CLOSE.length);
			expect(json).not.toContain('<');
			expect(JSON.parse(json)).toEqual(JSON.parse(JSON.stringify(data)));
		})
	);
});
