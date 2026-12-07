import { expect, test } from 'vitest';
import { PUBLIC_BLOG_ROUTE_IDS } from '$lib/server/siteIndex';
import { GET, prerender, trailingSlash } from './+server';

const visit = (search: string) => () => GET({ url: new URL(`https://preview.example/tools/youtube-comment-searcher/${search}`) } as Parameters<typeof GET>[0]);

test('the retired searcher path permanently redirects to the comment finder', () => {
	expect(visit('')).toThrow(expect.objectContaining({ status: 301, location: '/tools/youtube-comment-finder/' }));
});

test('the redirect keeps a shared search link working', () => {
	expect(visit('?v=dQw4w9WgXcQ&q=zoo')).toThrow(expect.objectContaining({ status: 301, location: '/tools/youtube-comment-finder/?v=dQw4w9WgXcQ&q=zoo' }));
});

test('the endpoint is served on demand with the trailing slash the tools layout uses', () => {
	expect({ prerender, trailingSlash }).toEqual({ prerender: false, trailingSlash: 'always' });
});

test('the retired path is listed in PUBLIC_BLOG_ROUTE_IDS', () => {
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain('/tools/youtube-comment-searcher');
});
