import type { LayoutServerLoad } from './$types';

import { canonicalUrl, livePages } from '$lib/server/siteIndex';
import { LOCALE_COOKIE, isBilingualPath, resolveLocale, type Locale } from '$lib/i18n/locale';

type LayoutValues = { canonical: string | null; livePages?: string[]; locale: Locale };

export const load: LayoutServerLoad = ({ cookies, request, url }): LayoutValues => ({
	// The single locale gate every page reads (MOD-11): bilingual surfaces
	// resolve the stored/browser preference; English-only surfaces get 'en'
	// so a pt-BR preference can never half-translate untranslated content.
	canonical: canonicalUrl(url.pathname),
	// Lets PageLink hold back a link until its page is live.
	livePages: livePages(new Date()),
	locale: isBilingualPath(url.pathname)
		? resolveLocale({
				cookie: cookies.get(LOCALE_COOKIE),
				acceptLanguage: request.headers.get('accept-language')
			})
		: 'en'
});
