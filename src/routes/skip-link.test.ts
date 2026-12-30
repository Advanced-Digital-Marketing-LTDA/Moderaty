// Keyboard users jump past the nav: every skip link must land on a focusable <main>.

import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import SkipLink from '$lib/components/landing/SkipLink.svelte';

vi.mock('$app/state', () => ({
	page: { data: { locale: 'en', canonical: 'https://moderaty.example/pricing' }, url: new URL('https://moderaty.example/') },
	navigating: { to: null }
}));

import BlogsLayout from './blogs/+layout.svelte';
import ContactPage from './contact/+page.svelte';
import VerifyPage from './contact/verify/+page.svelte';
import GuidesLayout from './guides/+layout.svelte';
import HowItWorks from './how-it-works/+page.svelte';
import Homepage from './+page.svelte';
import Pricing from './pricing/+page.svelte';
import Terms from './terms/+page.svelte';
import ToolsLayout from './tools/+layout.svelte';

test('the skip link points at the default main target', () => {
	expect(render(SkipLink).body).toContain('href="#main-content"');
});

test('the skip link accepts another target', () => {
	expect(render(SkipLink, { props: { target: 'blog-content' } }).body).toContain('href="#blog-content"');
});

test('every page with a skip link gives it a focusable <main> to land on', () => {
	const site = { locale: 'en', canonical: 'https://moderaty.example/', siteOrigin: 'https://moderaty.example' };
	const children = createRawSnippet(() => ({ render: () => '<p>page</p>' }));
	const pages = [
		[Homepage, { data: site }],
		[Pricing, {}],
		[HowItWorks, { data: site }],
		[ContactPage, { data: { sent: false, optInText: 'opt in' } }],
		[VerifyPage, { data: { state: 'invalid', email: null } }],
		[Terms, {}],
		[BlogsLayout, { children }],
		[GuidesLayout, { children }],
		[ToolsLayout, { children }]
	] as const;
	for (const [Page, props] of pages) {
		const { body } = render(Page as never, { props: props as never });
		const target = body.match(/<a href="#([^"]+)" class="skip-link/)?.[1];
		expect(target).toBeDefined();
		expect(body).toMatch(new RegExp(`<main id="${target}"[^>]*tabindex="-1"`));
	}
});
