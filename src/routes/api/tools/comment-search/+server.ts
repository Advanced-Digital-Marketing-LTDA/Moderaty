import { json } from '@sveltejs/kit';
import { loadCommentPage } from '$lib/server/commentSearchService';
import type { CommentPageResponse, SearchFailure, SearchFailureKind } from '$lib/tools/commentSearchTypes';
import type { RequestHandler } from './$types';

const FAILURE_STATUS: Record<SearchFailureKind, number> = {
	invalid_link: 400,
	invalid_query: 400,
	video_unavailable: 404,
	comments_disabled: 409,
	no_comments: 409,
	youtube_refused: 502,
	quota_exhausted: 503,
	rate_limited: 429,
	video_limit: 403,
	not_configured: 500,
	failed: 502
};

function failureResponse(failure: SearchFailure): Response {
	const headers: Record<string, string> = {};
	if (failure.retryAfterSeconds) headers['Retry-After'] = String(failure.retryAfterSeconds);
	return json({ failure }, { status: FAILURE_STATUS[failure.kind], headers });
}

/**
 * The next page of a comment search: `?v=<videoId>&q=<text>&pageToken=<token>`. Counts against the visitor's rate
 * limit, and the video against the requester's daily allowance (the account's when signed in).
 */
export const GET: RequestHandler = async ({ url, getClientAddress, locals }) => {
	const videoId = url.searchParams.get('v') ?? '';
	const query = url.searchParams.get('q') ?? '';
	const pageToken = url.searchParams.get('pageToken');
	if (!pageToken) return failureResponse({ kind: 'invalid_query' });
	const page = await loadCommentPage({ clientAddress: getClientAddress(), userId: locals.user?.id ?? null }, { videoId, query, pageToken });
	if (!page.ok) return failureResponse(page.failure);
	return json({ comments: page.value.comments, nextPageToken: page.value.nextPageToken } satisfies CommentPageResponse, {
		headers: { 'Cache-Control': 'no-store' }
	});
};
