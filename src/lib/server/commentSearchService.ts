import { db } from '$lib/server/db';
import {
	assertVideoId,
	CommentSearchError,
	fetchSearchVideo,
	searchVideoComments,
	validateSearchRequest,
	youtubeApiKey,
	type CommentSearchPage
} from '$lib/server/commentSearch';
import { userIsFunded } from '$lib/server/billing/ingestion';
import { COMMENT_SEARCH_RATE_LIMIT, consumeRateLimit } from '$lib/server/rateLimit';
import { claimVideo, readVideoAllowance, releaseVideo, type AllowanceRequester, type FinderRequester } from '$lib/server/videoAllowance';
import type { SearchFailure, SearchVideo, VideoAllowance } from '$lib/tools/commentSearchTypes';

export type { FinderRequester } from '$lib/server/videoAllowance';

/** How long one YouTube request may take, retries included. */
const REQUEST_BUDGET_MS = 15_000;

export type SearchOutcome<T> = { ok: true; value: T } | { ok: false; failure: SearchFailure };

/** Looks up whether a signed-in requester's account is on a funded team, which sets its daily allowance. */
async function allowanceRequester(requester: FinderRequester): Promise<AllowanceRequester> {
	if (!requester.userId) return { clientAddress: requester.clientAddress, account: null };
	return { clientAddress: requester.clientAddress, account: { userId: requester.userId, paid: await userIsFunded(requester.userId) } };
}

function failureOf(error: unknown): SearchOutcome<never> {
	if (error instanceof CommentSearchError) return { ok: false, failure: { kind: error.kind } };
	console.error('[comment-search] request failed unexpectedly:', error);
	return { ok: false, failure: { kind: 'failed' } };
}

/**
 * Runs one YouTube request about a video: checks the API key and the request's shape (`validate` throws on a
 * malformed one, before anything is counted), counts the request against the visitor's rate limit, counts the video
 * against the requester's daily allowance (set by their account's billing; refunded when YouTube doesn't know the
 * video), then calls YouTube. Every failure comes back as a value the page can show; unexpected ones are logged
 * first.
 */
async function guarded<T>(
	requester: FinderRequester,
	videoId: string,
	validate: () => void,
	work: (apiKey: string, deadline: number) => Promise<T>
): Promise<SearchOutcome<T>> {
	try {
		const apiKey = youtubeApiKey();
		validate();
		const limit = await consumeRateLimit(db, COMMENT_SEARCH_RATE_LIMIT, requester.clientAddress, Date.now());
		if (!limit.allowed) return { ok: false, failure: { kind: 'rate_limited', retryAfterSeconds: limit.retryAfterSeconds } };
		const who = await allowanceRequester(requester);
		const claim = await claimVideo(db, who, videoId, Date.now());
		if (!claim.allowed) return { ok: false, failure: { kind: 'video_limit' } };
		return { ok: true, value: await refundUnavailable(who, videoId, work(apiKey, Date.now() + REQUEST_BUDGET_MS)) };
	} catch (error) {
		return failureOf(error);
	}
}

/**
 * A video YouTube doesn't know gives its slot back, so a mistyped link or a since-deleted video costs nothing. The
 * YouTube error is rethrown; a failed release throws its own error instead, which the caller logs.
 */
async function refundUnavailable<T>(requester: AllowanceRequester, videoId: string, request: Promise<T>): Promise<T> {
	try {
		return await request;
	} catch (error) {
		if (error instanceof CommentSearchError && error.kind === 'video_unavailable') await releaseVideo(db, requester, videoId, Date.now());
		throw error;
	}
}

/** Loads a video's title, channel and counts. */
export function loadVideo(requester: FinderRequester, videoId: string): Promise<SearchOutcome<SearchVideo>> {
	return guarded(
		requester,
		videoId,
		() => assertVideoId(videoId),
		(apiKey, deadline) => fetchSearchVideo(videoId, apiKey, deadline)
	);
}

export function loadCommentPage(
	requester: FinderRequester,
	request: { videoId: string; query: string; pageToken: string | null }
): Promise<SearchOutcome<CommentSearchPage>> {
	return guarded(
		requester,
		request.videoId,
		() => validateSearchRequest(request),
		(apiKey, deadline) => searchVideoComments(request, apiKey, deadline)
	);
}

/** Videos the requester has loaded today, for the page to show the sign-up or buy prompt once they are used up. */
export async function videoAllowance(requester: FinderRequester): Promise<SearchOutcome<VideoAllowance>> {
	try {
		return { ok: true, value: await readVideoAllowance(db, await allowanceRequester(requester), Date.now()) };
	} catch (error) {
		return failureOf(error);
	}
}

/** A video whose comments can't be searched: turned off, or none yet. Null when a search can run. */
export function unsearchable(video: SearchVideo): SearchFailure | null {
	if (video.commentsDisabled) return { kind: 'comments_disabled' };
	if (video.commentCount === 0) return { kind: 'no_comments' };
	return null;
}
