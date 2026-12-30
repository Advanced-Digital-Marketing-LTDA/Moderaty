// SSR render tests for the post-deletion confirmation page: it is one of the
// bilingual surfaces, so it must speak whichever locale it is given.

import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { SUPPORTED_LOCALES } from '$lib/i18n/locale';
import { t } from '$lib/i18n/messages';

// The page mounts LanguageSwitcher (MOD-11), which reads $app/state's page.url
// for its return path — mock it the same way LanguageSwitcher.test.ts does.
vi.mock('$app/state', () => ({
	page: { url: new URL('https://moderaty.example/account-deleted') }
}));

import Page from './+page.svelte';

test('the page renders in the requested locale, offers the selector and leads home', () => {
	fc.assert(
		fc.property(fc.constantFrom(...SUPPORTED_LOCALES), (locale) => {
			const body = render(Page, { props: { data: { locale } } as never }).body;
			for (const key of ['accountDeletedTitle', 'accountDeletedBody', 'accountDeletedBackHome', 'languageLabel'] as const) {
				expect(body).toContain(t(locale, key));
			}
			expect(body).toContain('href="/"');
			expect(body).toContain('name="locale"');
		})
	);
});
