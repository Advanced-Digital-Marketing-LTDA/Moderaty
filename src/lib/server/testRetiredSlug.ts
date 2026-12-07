// Test support: the shared checks for a retired public slug that 301s to its new path.
import { isRedirect } from '@sveltejs/kit';
import { expect, test } from 'vitest';

type RetiredSlugModule<Event extends { url: URL }> = { GET: (event: Event) => unknown; prerender: unknown; trailingSlash: unknown };

export function retiredSlugRedirectTests<Event extends { url: URL }>(route: RetiredSlugModule<Event>, retiredPath: string, newPath: string, sampleSearch: string): void {
	function redirectFor(search: string) {
		try {
			route.GET({ url: new URL(`https://preview.example${retiredPath}${search}`) } as Event);
		} catch (thrown) {
			if (isRedirect(thrown)) return thrown;
			throw thrown;
		}
		throw new Error('GET returned a response instead of redirecting');
	}

	test(`${retiredPath} permanently redirects to ${newPath}`, () => {
		const redirect = redirectFor('');
		expect(redirect.status).toBe(301);
		expect(redirect.location).toBe(newPath);
	});

	test('the redirect keeps the query string', () => {
		expect(redirectFor(sampleSearch).location).toBe(`${newPath}${sampleSearch}`);
	});

	test('the endpoint is served on demand with the trailing slash the tools layout uses', () => {
		expect(route.prerender).toBe(false);
		expect(route.trailingSlash).toBe('always');
	});
}
