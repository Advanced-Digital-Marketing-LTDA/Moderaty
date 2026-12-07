import { expect, test } from 'vitest';
import { PUBLIC_BLOG_ROUTE_IDS } from '$lib/server/siteIndex';
import { retiredSlugRedirectTests } from '$lib/server/testRetiredSlug';
import * as route from './+server';

retiredSlugRedirectTests(route, '/tools/youtube-comment-searcher/', '/tools/youtube-comment-finder/', '?v=dQw4w9WgXcQ&q=zoo');

test('the retired path is listed in PUBLIC_BLOG_ROUTE_IDS', () => {
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain('/tools/youtube-comment-searcher');
});
