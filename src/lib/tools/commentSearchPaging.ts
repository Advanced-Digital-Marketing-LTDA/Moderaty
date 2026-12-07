import type { CommentPageResponse, SearchComment, SearchFailure } from '$lib/tools/commentSearchTypes';
import { parseYoutubeVideoId } from '$lib/tools/youtubeVideoId';

/** The comments loaded after the first page of one search, and where the next page starts. */
export type Paging = {
	more: { comment: SearchComment; index: number }[];
	nextToken: string | null;
	failure: SearchFailure | null;
	autoLoadPaused: boolean;
};

export type PageResult = { ok: true; page: CommentPageResponse } | { ok: false; failure: SearchFailure };

export function freshPaging(nextToken: string | null): Paging {
	return { more: [], nextToken, failure: null, autoLoadPaused: false };
}

/**
 * Applies a next-page answer to the paging it was requested from. `current` is a new object whenever the search
 * changes, so an answer that arrives after that (`current !== started`) belongs to the old search and is dropped.
 */
export function applyPageResult(current: Paging, started: Paging, firstPage: SearchComment[], result: PageResult): Paging {
	if (current !== started) return current;
	if (!result.ok) return { ...current, failure: result.failure, autoLoadPaused: true };
	const seen = new Set([...firstPage, ...current.more.map((item) => item.comment)].map((comment) => comment.id));
	const fresh = result.page.comments.filter((comment) => !seen.has(comment.id));
	return {
		...current,
		more: [...current.more, ...fresh.map((comment, index) => ({ comment, index }))],
		nextToken: result.page.nextPageToken,
		failure: null
	};
}

/** The video to load for what the link box holds, unless that video is already on its way. */
export function autoLoadTarget(text: string, pendingVideoId: string | null): string | null {
	const id = parseYoutubeVideoId(text);
	return id && id !== pendingVideoId ? id : null;
}
