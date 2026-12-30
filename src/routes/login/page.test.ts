// What a visitor can do from the sign-in page, in either language.

import fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';

vi.mock('$app/state', () => ({
	page: { url: new URL('https://moderaty.example/login') }
}));

import { t } from '$lib/i18n/messages';
import Page from './+page.svelte';

test('offers one sign-in link and the ways back, under the reader’s language', () => {
	fc.assert(
		fc.property(fc.constantFrom('en' as const, 'pt-BR' as const), (locale) => {
			const { head, body } = render(Page, { props: { data: { locale } } as never });

			expect(body.split('href="/api/auth/google/login"')).toHaveLength(2);
			const nav = body.match(/<nav[^>]*class="login-links[^"]*"[^>]*>([\s\S]*?)<\/nav>/)!;
			expect(nav[0]).toContain(`aria-label="${t(locale, 'signInMoreLinks')}"`);
			expect([...nav[1].matchAll(/href="([^"]*)"/g)].map((link) => link[1])).toEqual([
				'/',
				'/privacy',
				'/terms',
				'/contact'
			]);
			expect(head).toContain(`<title>${t(locale, 'signInTitle')}</title>`);
		})
	);
});
