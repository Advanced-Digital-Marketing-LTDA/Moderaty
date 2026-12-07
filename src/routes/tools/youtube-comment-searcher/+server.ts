import { redirect } from '@sveltejs/kit';
import { YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';
import type { RequestHandler } from './$types';

// This slug was retired when the page moved to /tools/youtube-comment-finder/.
// Served on demand so the 301 survives alongside the prerendered pages.
export const prerender = false;
export const trailingSlash = 'always';

export const GET: RequestHandler = ({ url }) => {
	throw redirect(301, `${YOUTUBE_COMMENT_SEARCHER.path}${url.search}`);
};
