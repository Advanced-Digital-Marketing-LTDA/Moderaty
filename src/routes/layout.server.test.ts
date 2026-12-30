// The root layout's locale projection is the single gate every page reads
// (MOD-11): bilingual surfaces resolve the stored/browser preference;
// English-only surfaces get 'en' no matter what the cookie says — a pt-BR
// preference must not half-translate the app shell around English content.

import * as fc from 'fast-check';
import { expect, test, vi } from 'vitest';

import { BILINGUAL_PATHS, LOCALE_COOKIE, SUPPORTED_LOCALES, resolveLocale } from '$lib/i18n/locale';
import { PUBLIC_PAGES, canonicalUrl } from '$lib/server/siteIndex';
import { load } from './+layout.server';

const env = vi.hoisted(() => ({ APP_URL: 'https://moderaty.example' }));
vi.mock('$env/dynamic/private', () => ({ env }));

function run(address: string, cookie?: string, acceptLanguage: string | null = null) {
	return load({
		cookies: { get: (name: string) => (name === LOCALE_COOKIE ? cookie : undefined) },
		request: { headers: { get: (name: string) => (name === 'accept-language' ? acceptLanguage : null) } },
		url: new URL(address)
	} as never) as { locale: string; canonical: string | null };
}

const slashless = (path: string) => path.replace(/(.)\/$/, '$1');
const bilingual = [...BILINGUAL_PATHS];
const path = fc.oneof(
	fc.tuple(fc.constantFrom(...bilingual, ...PUBLIC_PAGES), fc.constantFrom('', '/')).map(([known, slash]) => (slashless(known) === '/' ? '/' : slashless(known) + slash)),
	fc.constantFrom('/dashboard', '/consent', '/org', '/login/extra'),
	fc.webPath().map((made) => made || '/')
);
const preference = fc.record({
	cookie: fc.option(fc.oneof(fc.constantFrom(...SUPPORTED_LOCALES), fc.string()), { nil: undefined }),
	acceptLanguage: fc.option(fc.oneof(fc.constantFrom('pt-BR,pt;q=0.9', 'pt', 'en-US', 'fr', '*'), fc.string()))
});

test('only the translated pages follow the visitor’s language preference', () => {
	fc.assert(
		fc.property(path, preference, (pathname, { cookie, acceptLanguage }) => {
			const address = new URL(`https://moderaty.example${pathname}`);
			const { locale } = run(address.href, cookie, acceptLanguage);
			const translated = bilingual.includes(slashless(address.pathname));
			expect(locale).toBe(translated ? resolveLocale({ cookie, acceptLanguage }) : 'en');
		}),
		{ numRuns: 500 }
	);
	// The preference really does reach a translated page.
	for (const pathname of bilingual) expect(run(`https://moderaty.example${pathname}`, 'pt-BR').locale).toBe('pt-BR');
});

test('a canonical is built from the configured origin and the path alone', () => {
	fc.assert(
		fc.property(path, fc.domain(), fc.webQueryParameters(), fc.webFragments(), (pathname, host, query, fragment) => {
			const bare = new URL(`https://moderaty.example${pathname}`);
			const decorated = new URL(`http://${host}${bare.pathname}?${query}#${fragment}`);
			const { canonical } = run(decorated.href);
			expect(canonical).toBe(run(bare.href).canonical);
			expect(canonical).toBe(canonicalUrl(bare.pathname));
			if (canonical !== null) {
				expect(new URL(canonical).origin).toBe(env.APP_URL);
				expect(slashless(new URL(canonical).pathname)).toBe(slashless(bare.pathname));
				expect(PUBLIC_PAGES.map(slashless)).toContain(slashless(bare.pathname));
			}
		}),
		{ numRuns: 300 }
	);
	for (const pathname of ['/pricing', '/how-it-works/']) expect(run(`https://moderaty.example${pathname}`).canonical).not.toBeNull();
});
