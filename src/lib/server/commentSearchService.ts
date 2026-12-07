import { db } from '$lib/server/db';
import { CommentSearchError, fetchSearchVideo, searchVideoComments, youtubeApiKey, type CommentSearchPage } from '$lib/server/commentSearch';
import { COMMENT_SEARCH_RATE_LIMIT, consumeRateLimit } from '$lib/server/rateLimit';
import type { SearchFailure, SearchVideo } from '$lib/tools/commentSearchTypes';

/** How long one YouTube request may take, retries included. */
const REQUEST_BUDGET_MS = 15_000;

export type SearchOutcome<T> = { ok: true; value: T } | { ok: false; failure: SearchFailure };

/**
 * Runs one YouTube request for a visitor: checks the API key, counts the request against the visitor's rate limit,
 * then calls YouTube. Every failure comes back as a value the page can show; unexpected ones are logged first.
 */
async function guarded<T>(clientAddress: string, work: (apiKey: string, deadline: number) => Promise<T>): Promise<SearchOutcome<T>> {
	try {
		const apiKey = youtubeApiKey();
		const limit = await consumeRateLimit(db, COMMENT_SEARCH_RATE_LIMIT, clientAddress, Date.now());
		if (!limit.allowed) return { ok: false, failure: { kind: 'rate_limited', retryAfterSeconds: limit.retryAfterSeconds } };
		return { ok: true, value: await work(apiKey, Date.now() + REQUEST_BUDGET_MS) };
	} catch (error) {
		if (error instanceof CommentSearchError) return { ok: false, failure: { kind: error.kind } };
		console.error('[comment-search] request failed unexpectedly:', error);
		return { ok: false, failure: { kind: 'failed' } };
	}
}

export function loadVideo(clientAddress: string, videoId: string): Promise<SearchOutcome<SearchVideo>> {
	return guarded(clientAddress, (apiKey, deadline) => fetchSearchVideo(videoId, apiKey, deadline));
}

export function loadCommentPage(
	clientAddress: string,
	request: { videoId: string; query: string; pageToken: string | null }
): Promise<SearchOutcome<CommentSearchPage>> {
	return guarded(clientAddress, (apiKey, deadline) => searchVideoComments(request, apiKey, deadline));
}

/** A video whose comments can't be searched: turned off, or none yet. Null when a search can run. */
export function unsearchable(video: SearchVideo): SearchFailure | null {
	if (video.commentsDisabled) return { kind: 'comments_disabled' };
	if (video.commentCount === 0) return { kind: 'no_comments' };
	return null;
}
