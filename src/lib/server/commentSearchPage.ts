import { redirect } from '@sveltejs/kit';
import { loadCommentPage, loadVideo, unsearchable, videoAllowance, type FinderRequester } from '$lib/server/commentSearchService';
import { parseYoutubeVideoId } from '$lib/tools/youtubeVideoId';
import { searchHref } from '$lib/tools/youtube-comment-search-content';
import type { AllowanceState, SearchState } from '$lib/tools/commentSearchTypes';

export interface SearchPageData {
	search: SearchState | null;
	allowance: AllowanceState;
}

async function searchFor(url: URL, requester: FinderRequester, basePath: string): Promise<SearchState | null> {
	const raw = url.searchParams.get('v');
	if (raw === null) return null;
	const query = url.searchParams.get('q')?.trim() || null;
	const state: SearchState = { input: raw, video: null, query, results: null, failure: null };
	const videoId = parseYoutubeVideoId(raw);
	if (!videoId) return { ...state, failure: { kind: 'invalid_link' } };
	if (raw !== videoId) redirect(303, searchHref(videoId, query, basePath));
	const video = await loadVideo(requester, videoId);
	if (!video.ok) return { ...state, failure: video.failure };
	const loaded = { ...state, input: videoId, video: video.value };
	if (!query) return loaded;
	const blocked = unsearchable(video.value);
	if (blocked) return { ...loaded, failure: blocked };
	const page = await loadCommentPage(requester, { videoId, query, pageToken: null });
	if (!page.ok) return { ...loaded, failure: page.failure };
	return { ...loaded, results: { comments: page.value.comments, nextPageToken: page.value.nextPageToken } };
}

/**
 * The finder page's data, shared by the public page and the dashboard's. The address holds the search: `?v=` loads
 * a video and `&q=` runs the first page of a search, so shared links and visits without JavaScript work. The
 * allowance is read after the search, so it counts the video just loaded.
 */
export async function loadSearchPage(url: URL, requester: FinderRequester, basePath: string): Promise<SearchPageData> {
	const search = await searchFor(url, requester, basePath);
	const read = await videoAllowance(requester);
	return { search, allowance: read.ok ? { ok: true, allowance: read.value } : read };
}
