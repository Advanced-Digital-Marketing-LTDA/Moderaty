import { redirect } from '@sveltejs/kit';
import { siteOrigin } from '$lib/server/siteIndex';
import { loadCommentPage, loadVideo, unsearchable } from '$lib/server/commentSearchService';
import { parseYoutubeVideoId } from '$lib/tools/youtubeVideoId';
import { searchHref } from '$lib/tools/youtube-comment-search-content';
import type { SearchState } from '$lib/tools/commentSearchTypes';
import type { PageServerLoad } from './$types';

// The page resets to the root layout (+page@.svelte), so it states the tools layout's options itself.
export const prerender = false;
export const trailingSlash = 'always';

/**
 * The address holds the search: `?v=` loads a video and `&q=` runs the first page of a search, so shared links and
 * visits without JavaScript work. Further pages come from /api/tools/comment-search.
 */
export const load: PageServerLoad = async ({ url, getClientAddress, setHeaders }) => {
	const base = { siteOrigin: siteOrigin() };
	const raw = url.searchParams.get('v');
	if (raw === null) return { ...base, search: null };
	// A search result page is never indexed; the canonical tag points at the bare page.
	setHeaders({ 'X-Robots-Tag': 'noindex' });
	const query = url.searchParams.get('q')?.trim() || null;
	const state: SearchState = { input: raw, video: null, query, results: null, failure: null };
	const videoId = parseYoutubeVideoId(raw);
	if (!videoId) return { ...base, search: { ...state, failure: { kind: 'invalid_link' } } satisfies SearchState };
	if (raw !== videoId) redirect(303, searchHref(videoId, query));
	const clientAddress = getClientAddress();
	const video = await loadVideo(clientAddress, videoId);
	if (!video.ok) return { ...base, search: { ...state, failure: video.failure } satisfies SearchState };
	const loaded = { ...state, input: videoId, video: video.value };
	if (!query) return { ...base, search: loaded satisfies SearchState };
	const blocked = unsearchable(video.value);
	if (blocked) return { ...base, search: { ...loaded, failure: blocked } satisfies SearchState };
	const page = await loadCommentPage(clientAddress, { videoId, query, pageToken: null });
	if (!page.ok) return { ...base, search: { ...loaded, failure: page.failure } satisfies SearchState };
	const results = { comments: page.value.comments, nextPageToken: page.value.nextPageToken };
	return { ...base, search: { ...loaded, results } satisfies SearchState };
};
