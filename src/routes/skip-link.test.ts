// Keyboard users jump past the nav: every skip link must land on a focusable <main>.

import * as fc from 'fast-check';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import SkipLink from '$lib/components/landing/SkipLink.svelte';

vi.mock('$app/state', () => ({
	page: { data: { locale: 'en', canonical: 'https://moderaty.example/pricing' }, url: new URL('https://moderaty.example/') },
	navigating: { to: null }
}));

const linkTarget = (body: string) => body.match(/<a href="#([^"]*)" class="skip-link/)?.[1];

test('the skip link points at the target it is given', () => {
	fc.assert(
		fc.property(fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/), (target) => {
			expect(linkTarget(render(SkipLink, { props: { target } }).body)).toBe(target);
		})
	);
});

test('every page with a skip link gives it a focusable <main> to land on', async () => {
	const site = { locale: 'en', canonical: 'https://moderaty.example/', siteOrigin: 'https://moderaty.example' };
	const children = createRawSnippet(() => ({ render: () => '<p>page</p>' }));
	const sources = import.meta.glob('./**/+{page,layout}*.svelte', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
	// Found by the component they import, so a new page with a skip link is covered too.
	const withSkipLink = Object.keys(sources).filter((file) => sources[file].includes('SkipLink.svelte'));
	expect(withSkipLink.length).toBeGreaterThan(0);
	const pages = await Promise.all(withSkipLink.map(async (file) => [file, (await import(/* @vite-ignore */ file)).default] as const));
	const deployment = fc.record({ locale: fc.constantFrom('en', 'pt-BR'), host: fc.domain() });
	fc.assert(
		fc.property(deployment, ({ locale, host }) => {
			for (const [file, Page] of pages) {
				const data = { ...site, locale, canonical: `https://${host}/`, siteOrigin: `https://${host}`, sent: false, optInText: 'opt in', state: 'invalid', email: null };
				const { body } = render(Page, { props: { data, form: null, children } as never });
				const target = linkTarget(body);
				expect(target, file).toBeDefined();
				expect(body, file).toMatch(new RegExp(`<main id="${target}"[^>]*tabindex="-1"`));
			}
		})
	);
});
