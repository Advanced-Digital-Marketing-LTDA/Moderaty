import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';

import { isLocale, resolveLocale, SUPPORTED_LOCALES, type Locale } from './locale';
import { MESSAGES, t } from './messages';

/** The language ranges a browser may send, and the supported locale each one names. */
const RANGES: [string, Locale | '*' | null][] = [
	['pt-BR', 'pt-BR'], ['pt', 'pt-BR'], ['en', 'en'], ['en-US', 'en'], ['en-GB', 'en'],
	['de', null], ['fr-FR', null], ['pt-PT', null], ['*', '*']
];
const quality = fc.oneof(fc.constantFrom(undefined, '0', '1', '-1', 'abc'), fc.integer({ min: 1, max: 999 }).map((n) => `0.${String(n).padStart(3, '0')}`));
const space = fc.constantFrom('', ' ', '  ');
const preference = fc.record({ range: fc.constantFrom(...RANGES), q: quality, extra: fc.constantFrom('', ';level=1'), upper: fc.boolean(), a: space, b: space });
const preferences = fc.array(preference, { maxLength: 6 });
type Preference = typeof preference extends fc.Arbitrary<infer T> ? T : never;

const header = (list: Preference[]) =>
	list.map(({ range: [tag], q, extra, upper, a, b }) => `${a}${upper ? tag.toUpperCase() : tag}${b}${extra}${q === undefined ? '' : `;${a}q=${q}${b}`}`).join(',');

/** RFC 9110 quality: absent is 1, and anything unreadable or not positive refuses the language. */
const weight = (q: string | undefined) => (q === undefined ? 1 : Number(q) > 0 ? Number(q) : 0);

/** The quality each supported locale is acceptable at; a refused or unnamed one is absent. */
function acceptable(list: Preference[]): Map<Locale, number> {
	const scores = new Map<Locale, number>();
	for (const locale of SUPPORTED_LOCALES) {
		const named = list.filter((p) => p.range[1] === locale).map((p) => weight(p.q));
		if (named.includes(0)) continue;
		const matches = named.length ? named : list.filter((p) => p.range[1] === '*').map((p) => weight(p.q)).filter((q) => q > 0);
		if (matches.length) scores.set(locale, Math.max(...matches));
	}
	return scores;
}

describe('locale resolution', () => {
	test('isLocale accepts exactly the supported locales', () => {
		const candidate = fc.oneof(
			fc.string(),
			fc.constantFrom(...SUPPORTED_LOCALES).chain((locale) => fc.constantFrom(locale, locale.toUpperCase(), locale.slice(0, 2), ` ${locale}`)),
			fc.constantFrom(null, undefined)
		);
		fc.assert(
			fc.property(candidate, (value) => {
				expect(isLocale(value)).toBe((SUPPORTED_LOCALES as readonly unknown[]).includes(value));
			})
		);
	});

	test('the browser gets an acceptable locale of the highest quality, or English when none is', () => {
		fc.assert(
			fc.property(preferences, (list) => {
				const chosen = resolveLocale({ acceptLanguage: header(list) });
				const scores = acceptable(list);
				if (scores.size === 0) expect(chosen).toBe('en');
				else expect(scores.get(chosen)).toBe(Math.max(...scores.values()));
			}),
			{ numRuns: 1000 }
		);
		expect(resolveLocale({})).toBe('en');
	});

	test('a supported cookie wins over the browser, and any other cookie is ignored', () => {
		fc.assert(
			fc.property(preferences, fc.constantFrom(...SUPPORTED_LOCALES), fc.string().filter((value) => !isLocale(value)), (list, saved, junk) => {
				const acceptLanguage = header(list);
				expect(resolveLocale({ cookie: saved, acceptLanguage })).toBe(saved);
				expect(resolveLocale({ cookie: junk, acceptLanguage })).toBe(resolveLocale({ acceptLanguage }));
			})
		);
	});
});

describe('message catalog', () => {
	test('every supported locale covers the full key set, derived not hardcoded', () => {
		// The key set is derived from the catalogs themselves so a newly added
		// key cannot slip past the parity check untranslated (MOD-11).
		const enKeys = Object.keys(MESSAGES.en).sort();
		fc.assert(
			fc.property(fc.shuffledSubarray([...SUPPORTED_LOCALES], { minLength: SUPPORTED_LOCALES.length }), (locales) => {
				for (const locale of locales) {
					expect(Object.keys(MESSAGES[locale]).sort(), `${locale} key set`).toEqual(enKeys);
					for (const key of enKeys) {
						expect(t(locale, key as keyof typeof MESSAGES.en).length, `${locale}.${key}`).toBeGreaterThan(0);
					}
				}
			})
		);
	});
});
