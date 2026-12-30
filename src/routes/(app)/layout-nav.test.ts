// The layout reads page.url from $app/state, which standalone rendering cannot provide, so each case sets it.
import * as fc from 'fast-check';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';

const mockPage = vi.hoisted(() => ({ url: new URL('http://localhost/dashboard') }));
vi.mock('$app/state', () => ({ page: mockPage }));

import { TEST_OWNER } from '$lib/server/testdb';

import Layout from './+layout.svelte';

const PAGES = ['/account', '/comment-finder', '/dashboard', '/help', '/org', '/usage'];
const children = createRawSnippet(() => ({ render: () => '<p></p>' }));

const path = fc.oneof(
	fc.constantFrom(...PAGES),
	fc.tuple(fc.constantFrom(...PAGES), fc.stringMatching(/^[a-z]{1,8}$/)).map(([page, rest]) => `${page}/${rest}`),
	fc.tuple(fc.constantFrom(...PAGES), fc.stringMatching(/^[a-z]{1,4}$/)).map(([page, rest]) => `${page}${rest}`),
	fc.webPath()
);

test('the navigation reaches every section and marks only the one being viewed', () => {
	fc.assert(
		fc.property(path, fc.stringMatching(/^[A-Z][a-z]{2,10}$/), (address, displayName) => {
			mockPage.url = new URL(`http://localhost${address}`);
			const { body } = render(Layout, {
				props: { data: { user: { ...TEST_OWNER, displayName }, orgs: [], maintenance: false }, children } as never
			});
			const bar = /<nav\b[^>]*>([\s\S]*?)<\/nav>/.exec(body)![1];
			const links = [...bar.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attributes, text]) => ({
				href: /href="([^"]*)"/.exec(attributes)![1],
				classes: /class="([^"]*)"/.exec(attributes)?.[1].split(/\s+/) ?? [],
				current: /aria-current="page"/.test(attributes),
				text
			}));
			const sections = links.filter((link) => !link.classes.includes('brand'));
			expect(sections.map((link) => link.href).toSorted()).toEqual(PAGES);
			expect(sections.find((link) => link.href === '/account')!.text).toBe(displayName);
			const viewing = mockPage.url.pathname;
			for (const link of links) {
				// Usage also covers the pages under it, where checkout returns to.
				const expected = !link.classes.includes('brand') && (viewing === link.href || (link.href === '/usage' && viewing.startsWith('/usage/')));
				expect([link.href, link.current, link.classes.includes('active')]).toEqual([link.href, expected, expected]);
			}
		}),
		{ numRuns: 200 }
	);
});
