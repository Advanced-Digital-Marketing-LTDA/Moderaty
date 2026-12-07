import { isRedirect } from '@sveltejs/kit';
import { expect, test } from 'vitest';
import { GET, prerender, trailingSlash } from './+server';

function redirectFor(search: string) {
	try {
		GET({ url: new URL(`https://preview.example/tools/youtube-comment-searcher/${search}`) } as Parameters<typeof GET>[0]);
	} catch (thrown) {
		if (isRedirect(thrown)) return thrown;
		throw thrown;
	}
	throw new Error('GET returned a response instead of redirecting');
}

test('the retired searcher path permanently redirects to the comment finder', () => {
	const redirect = redirectFor('');
	expect(redirect.status).toBe(301);
	expect(redirect.location).toBe('/tools/youtube-comment-finder/');
});

test('the redirect keeps a shared search link working', () => {
	expect(redirectFor('?v=dQw4w9WgXcQ&q=zoo').location).toBe('/tools/youtube-comment-finder/?v=dQw4w9WgXcQ&q=zoo');
});

test('the endpoint is served on demand with the trailing slash the tools layout uses', () => {
	expect(prerender).toBe(false);
	expect(trailingSlash).toBe('always');
});

test('the redirect is exempt from the database-backed session lookup', async () => {
	const { PUBLIC_BLOG_ROUTE_IDS } = await import('$lib/server/siteIndex');
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain('/tools/youtube-comment-searcher');
});
