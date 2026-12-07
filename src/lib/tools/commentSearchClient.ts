import type { CommentPageResponse, SearchComment, SearchFailure, SearchFailureKind } from '$lib/tools/commentSearchTypes';
import { YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';

const KINDS: readonly SearchFailureKind[] = [
	'invalid_link',
	'invalid_query',
	'video_limit',
	'video_unavailable',
	'comments_disabled',
	'no_comments',
	'youtube_refused',
	'quota_exhausted',
	'rate_limited',
	'not_configured',
	'failed'
];

const ENDPOINT = '/api/tools/comment-search';

type FetchLike = (input: string) => Promise<Response>;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The failure a refused next-page response carries. A body the page can't read is logged and becomes 'failed'. */
export function readFailure(body: unknown, status: number): SearchFailure {
	const failure = isObject(body) ? body.failure : undefined;
	if (isObject(failure) && typeof failure.kind === 'string' && (KINDS as readonly string[]).includes(failure.kind)) {
		const kind = failure.kind as SearchFailureKind;
		const retry = failure.retryAfterSeconds;
		return typeof retry === 'number' && Number.isFinite(retry) && retry > 0 ? { kind, retryAfterSeconds: retry } : { kind };
	}
	console.error(`[comment-search] the next-page request failed with HTTP ${status} and an unreadable body`);
	return { kind: 'failed' };
}

function isComment(value: unknown): value is SearchComment {
	return (
		isObject(value) &&
		typeof value.id === 'string' &&
		typeof value.isReply === 'boolean' &&
		typeof value.author === 'string' &&
		typeof value.text === 'string' &&
		typeof value.publishedAt === 'string' &&
		typeof value.url === 'string' &&
		(value.avatarUrl === null || typeof value.avatarUrl === 'string') &&
		(value.likeCount === null || typeof value.likeCount === 'number') &&
		(value.replyCount === null || typeof value.replyCount === 'number')
	);
}

/** Fetches the next page of a search. Every way it can fail comes back as a failure, never a throw. */
export async function fetchNextPage(
	request: { videoId: string; query: string; pageToken: string },
	fetcher: FetchLike = fetch
): Promise<{ ok: true; page: CommentPageResponse } | { ok: false; failure: SearchFailure }> {
	const params = new URLSearchParams({ v: request.videoId, q: request.query, pageToken: request.pageToken });
	let response: Response;
	try {
		response = await fetcher(`${ENDPOINT}?${params}`);
	} catch (error) {
		console.error('[comment-search] the next-page request did not complete:', error);
		return { ok: false, failure: { kind: 'failed' } };
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = null;
	}
	if (!response.ok) return { ok: false, failure: readFailure(body, response.status) };
	const comments = isObject(body) ? body.comments : undefined;
	const next = isObject(body) ? body.nextPageToken : undefined;
	if (!Array.isArray(comments) || !comments.every(isComment) || !(next === null || typeof next === 'string')) {
		console.error('[comment-search] the next-page response is malformed');
		return { ok: false, failure: { kind: 'failed' } };
	}
	return { ok: true, page: { comments, nextPageToken: next } };
}

/** The address for raw text in the link box: the server answers with the video, or says it isn't a link. */
export function rawLinkHref(text: string, basePath: string = YOUTUBE_COMMENT_SEARCHER.path): string {
	return `${basePath}?${new URLSearchParams({ v: text })}`;
}

/**
 * Copies text to the clipboard. A failure is logged with what was being copied and returned as false, so the
 * caller shows the visitor that the copy didn't happen.
 */
export async function copyText(text: string, clipboard: Pick<Clipboard, 'writeText'> | undefined, what: string): Promise<boolean> {
	try {
		if (!clipboard) throw new Error('This browser has no clipboard access.');
		await clipboard.writeText(text);
		return true;
	} catch (error) {
		console.error(`[comment-search] copying ${what} failed:`, error);
		return false;
	}
}
