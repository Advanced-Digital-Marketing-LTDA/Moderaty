import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { segmentConsentText } from './consentText';
import { CONSENT_CHECKBOX_TEXT } from './server/legal';

describe('segmentConsentText', () => {
	it('splits the real consent sentence into exact text and link segments', () => {
		expect(segmentConsentText(CONSENT_CHECKBOX_TEXT)).toEqual([
			{ text: 'I am at least 18 years old and agree to the ' },
			{ text: 'Terms of Service', href: '/terms' },
			{ text: ', ' },
			{ text: 'Privacy Policy', href: '/privacy' },
			{ text: ', and ' },
			{ text: 'Data Processing Agreement', href: '/dpa' }
		]);
	});

	const TITLES = [
		{ title: 'Terms of Service', href: '/terms' },
		{ title: 'Privacy Policy', href: '/privacy' },
		{ title: 'Data Processing Agreement', href: '/dpa' }
	];
	// Words around the titles, which may name a title again later in the sentence.
	const filler = fc.oneof(fc.constant(''), fc.stringMatching(/^[ a-z,.()-]{1,20}$/));
	const sentence = fc.tuple(filler, filler, filler, filler, fc.option(fc.constantFrom(...TITLES), { nil: undefined }));

	it('links the first mention of each document and preserves every character', () => {
		fc.assert(
			fc.property(sentence, ([before, first, second, after, repeated]) => {
				const tail = `${after}${repeated?.title ?? ''}`;
				const text = `${before}${TITLES[0].title}${first}${TITLES[1].title}${second}${TITLES[2].title}${tail}`;
				const segments = segmentConsentText(text);
				expect(segments.map((s) => s.text).join('')).toBe(text);
				expect(segments.every((s) => s.text.length > 0)).toBe(true);
				expect(segments.filter((s) => s.href)).toEqual(TITLES.map(({ title, href }) => ({ text: title, href })));
				expect(segments[0].href === undefined).toBe(before !== '');
				if (tail) expect(segments.at(-1)).toEqual({ text: tail });
			})
		);
	});

	it('fails loudly, naming the document, when a title is missing', () => {
		fc.assert(
			fc.property(fc.constantFrom(...TITLES), sentence, ({ title }, [before, first, second, after]) => {
				const present = TITLES.filter((doc) => doc.title !== title);
				const text = `${before}${present[0].title}${first}${present[1].title}${second}${after}`;
				expect(() => segmentConsentText(text)).toThrowError(`consent sentence is missing the "${title}" link target`);
			})
		);
	});
});
