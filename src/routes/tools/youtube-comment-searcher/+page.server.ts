import { siteOrigin } from '$lib/server/siteIndex';
import { loadSearchPage } from '$lib/server/commentSearchPage';
import { YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';
import type { PageServerLoad } from './$types';

// The page resets to the root layout (+page@.svelte), so it states the tools layout's options itself.
export const prerender = false;
export const trailingSlash = 'always';

/** Further pages come from /api/tools/comment-search. A signed-in visitor searches on their account's allowance. */
export const load: PageServerLoad = async ({ url, getClientAddress, setHeaders, locals }) => {
	// A search result page is never indexed; the canonical tag points at the bare page.
	if (url.searchParams.has('v')) setHeaders({ 'X-Robots-Tag': 'noindex' });
	const data = await loadSearchPage(url, { clientAddress: getClientAddress(), userId: locals.user?.id ?? null }, YOUTUBE_COMMENT_SEARCHER.path);
	return { siteOrigin: siteOrigin(), ...data };
};
