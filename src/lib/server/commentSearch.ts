import { env } from '$env/dynamic/private';
import { fetchWithRetry } from '$lib/server/http';
import { isVideoId } from '$lib/tools/youtubeVideoId';
import type { SearchComment, SearchFailureKind, SearchVideo } from '$lib/tools/commentSearchTypes';

/**
 * The public comment searcher's YouTube client. It calls the Data API with YOUTUBE_API_KEY (public videos need no
 * OAuth), never with a channel owner's grant, so its units are billed to the key's own Google Cloud project and are
 * not recorded in the moderation quota meter (quota.ts). Nothing it reads is stored or logged: comment text,
 * handles and avatars go to the visitor's browser only.
 */

const YOUTUBE_API_ORIGIN = 'https://www.googleapis.com';

/** Results per page, as on the reference tool. */
export const SEARCH_PAGE_SIZE = 20;
/** Longest search text accepted. */
export const MAX_QUERY_LENGTH = 200;
/** YouTube page tokens are opaque URL-safe strings. Anything else never reaches YouTube. */
const PAGE_TOKEN = /^[\w=-]{1,1024}$/;

/** Image hosts allowed by the content security policy (sveltekit.options.js). Other hosts are not rendered. */
export const THUMBNAIL_HOST = 'i.ytimg.com';
export const AVATAR_HOST = 'yt3.ggpht.com';

export class CommentSearchError extends Error {
	readonly kind: SearchFailureKind;
	constructor(kind: SearchFailureKind, message: string) {
		super(message);
		this.name = 'CommentSearchError';
		this.kind = kind;
	}
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A field YouTube may leave out: absent is null, any other type is a malformed response (I2). */
function optionalText(value: unknown, context: string): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== 'string') throw new CommentSearchError('failed', `${context} is not a string`);
	return value;
}

/** YouTube sends counts as decimal strings. Absent is null; anything but a non-negative integer is malformed (I2). */
function optionalCount(value: unknown, context: string): number | null {
	if (value === undefined || value === null) return null;
	const count = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : typeof value === 'number' ? value : NaN;
	if (!Number.isSafeInteger(count) || count < 0) throw new CommentSearchError('failed', `${context} is not a non-negative integer`);
	return count;
}

/** An https image URL on the one allowed host, or null. */
function imageOn(host: string, value: unknown): string | null {
	if (typeof value !== 'string') return null;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' && url.hostname === host ? url.href : null;
	} catch {
		return null;
	}
}

/** Reads YOUTUBE_API_KEY at the start of each request. A missing key fails loudly. */
export function youtubeApiKey(): string {
	const key = env.YOUTUBE_API_KEY?.trim();
	if (!key) {
		console.error('[comment-search] YOUTUBE_API_KEY is not configured; the comment searcher cannot call YouTube');
		throw new CommentSearchError('not_configured', 'YOUTUBE_API_KEY is not configured');
	}
	return key;
}

function apiUrl(path: string, params: Record<string, string>, apiKey: string): URL {
	const url = new URL(`/youtube/v3/${path}`, YOUTUBE_API_ORIGIN);
	for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
	url.searchParams.set('key', apiKey);
	return url;
}

/** The first `reason` in a YouTube error body, or null when the body has none. */
function errorReason(body: string): string | null {
	try {
		const parsed: unknown = JSON.parse(body);
		const errors = isObject(parsed) && isObject(parsed.error) ? parsed.error.errors : undefined;
		const first: unknown = Array.isArray(errors) ? errors[0] : undefined;
		return isObject(first) && typeof first.reason === 'string' ? first.reason : null;
	} catch {
		return null;
	}
}

const QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded']);

/** Maps a refused YouTube response to the failure the visitor sees. Every refusal is logged with its status and reason. */
function refusal(operation: string, status: number, body: string, videoId: string): CommentSearchError {
	const reason = errorReason(body);
	console.error(`[comment-search] ${operation} failed for video ${videoId}: HTTP ${status}${reason ? ` (${reason})` : ''}`);
	if (reason && QUOTA_REASONS.has(reason)) return new CommentSearchError('quota_exhausted', `${operation}: ${reason}`);
	if (reason === 'commentsDisabled') return new CommentSearchError('comments_disabled', `${operation}: ${reason}`);
	if (reason === 'videoNotFound' || status === 404) return new CommentSearchError('video_unavailable', `${operation}: HTTP ${status}`);
	if (status >= 400 && status < 500) return new CommentSearchError('youtube_refused', `${operation}: HTTP ${status}`);
	return new CommentSearchError('failed', `${operation}: HTTP ${status}`);
}

async function getJson(operation: string, url: URL, videoId: string, deadline: number): Promise<JsonObject> {
	let response: Response;
	try {
		response = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, deadline);
	} catch (error) {
		console.error(`[comment-search] ${operation} request for video ${videoId} did not complete:`, error);
		throw new CommentSearchError('failed', `${operation} request failed`);
	}
	const body = await response.text();
	if (!response.ok) throw refusal(operation, response.status, body, videoId);
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		console.error(`[comment-search] ${operation} for video ${videoId} returned invalid JSON`);
		throw new CommentSearchError('failed', `${operation} returned invalid JSON`);
	}
	if (!isObject(parsed) || !Array.isArray(parsed.items)) {
		console.error(`[comment-search] ${operation} for video ${videoId} returned no items array`);
		throw new CommentSearchError('failed', `${operation} response is malformed`);
	}
	return parsed;
}

function thumbnailUrl(snippet: JsonObject): string | null {
	const thumbnails = isObject(snippet.thumbnails) ? snippet.thumbnails : {};
	for (const size of ['medium', 'high', 'default']) {
		const thumbnail = thumbnails[size];
		const url = isObject(thumbnail) ? imageOn(THUMBNAIL_HOST, thumbnail.url) : null;
		if (url) return url;
	}
	return null;
}

/** Throws `invalid_link` unless `videoId` has the shape of a YouTube video ID. */
export function assertVideoId(videoId: string): void {
	if (!isVideoId(videoId)) throw new CommentSearchError('invalid_link', 'not a video ID');
}

type CommentSearchRequest = { videoId: string; query: string; pageToken: string | null };

/** Checks a comment search request and returns it with the search text trimmed; throws `invalid_link` or `invalid_query`. */
export function validateSearchRequest(request: CommentSearchRequest): CommentSearchRequest {
	const query = request.query.trim();
	assertVideoId(request.videoId);
	if (!query || query.length > MAX_QUERY_LENGTH) throw new CommentSearchError('invalid_query', 'search text is empty or too long');
	if (request.pageToken !== null && !PAGE_TOKEN.test(request.pageToken)) throw new CommentSearchError('invalid_query', 'page token is malformed');
	return { videoId: request.videoId, query, pageToken: request.pageToken };
}

/**
 * Loads a public video's title, channel and counts (videos.list, 1 unit). An empty result means the video is
 * deleted or private. A video without a comment count has its comments turned off.
 */
export async function fetchSearchVideo(videoId: string, apiKey: string, deadline: number): Promise<SearchVideo> {
	assertVideoId(videoId);
	const data = await getJson('videos.list', apiUrl('videos', { part: 'snippet,statistics', id: videoId }, apiKey), videoId, deadline);
	const item: unknown = (data.items as unknown[])[0];
	if (item === undefined) throw new CommentSearchError('video_unavailable', 'videos.list returned no video');
	try {
		if (!isObject(item) || item.id !== videoId || !isObject(item.snippet)) throw new CommentSearchError('failed', 'video resource is malformed');
		const title = optionalText(item.snippet.title, 'video title');
		if (!title) throw new CommentSearchError('failed', 'video title is missing');
		const statistics = isObject(item.statistics) ? item.statistics : {};
		const commentCount = optionalCount(statistics.commentCount, 'video commentCount');
		return {
			id: videoId,
			title,
			channelTitle: optionalText(item.snippet.channelTitle, 'video channelTitle') ?? '',
			thumbnailUrl: thumbnailUrl(item.snippet),
			viewCount: optionalCount(statistics.viewCount, 'video viewCount'),
			commentCount,
			commentsDisabled: commentCount === null
		};
	} catch (error) {
		console.error(`[comment-search] videos.list for video ${videoId} returned a malformed video:`, error instanceof Error ? error.message : error);
		throw error;
	}
}

function commentUrl(videoId: string, commentId: string): string {
	const url = new URL('/watch', 'https://www.youtube.com');
	url.searchParams.set('v', videoId);
	url.searchParams.set('lc', commentId);
	return url.href;
}

/** Parses one comment resource. Returns null when a field the card needs is missing or malformed (I1). */
function parseComment(resource: unknown, videoId: string, isReply: boolean, replyCount: number | null): SearchComment | null {
	if (!isObject(resource) || !isObject(resource.snippet)) return null;
	const snippet = resource.snippet;
	const { id } = resource;
	const text = snippet.textDisplay;
	const publishedAt = snippet.publishedAt;
	if (typeof id !== 'string' || !id || typeof text !== 'string' || !text) return null;
	if (typeof publishedAt !== 'string' || Number.isNaN(Date.parse(publishedAt))) return null;
	const author = typeof snippet.authorDisplayName === 'string' && snippet.authorDisplayName ? snippet.authorDisplayName : null;
	let likeCount: number | null;
	try {
		likeCount = optionalCount(snippet.likeCount, 'comment likeCount');
	} catch {
		return null;
	}
	return {
		id,
		isReply,
		author: author ?? 'Unknown author',
		avatarUrl: imageOn(AVATAR_HOST, snippet.authorProfileImageUrl),
		publishedAt,
		text,
		likeCount,
		replyCount,
		url: commentUrl(videoId, id)
	};
}

/** Parses one thread into its top-level card plus the included replies that contain the search text. */
function parseThread(item: unknown, videoId: string, needle: string): { cards: SearchComment[]; skipped: number } {
	if (!isObject(item) || !isObject(item.snippet)) return { cards: [], skipped: 1 };
	let replyCount: number | null;
	try {
		replyCount = optionalCount(item.snippet.totalReplyCount, 'thread totalReplyCount');
	} catch {
		return { cards: [], skipped: 1 };
	}
	const top = parseComment(item.snippet.topLevelComment, videoId, false, replyCount);
	if (!top) return { cards: [], skipped: 1 };
	const cards = [top];
	let skipped = 0;
	const replies = isObject(item.replies) && Array.isArray(item.replies.comments) ? item.replies.comments : [];
	for (const raw of replies) {
		const reply = parseComment(raw, videoId, true, null);
		if (!reply) skipped++;
		else if (reply.text.toLowerCase().includes(needle)) cards.push(reply);
	}
	return { cards, skipped };
}

export interface CommentSearchPage {
	comments: SearchComment[];
	nextPageToken: string | null;
	/** Items YouTube returned that were malformed and left out. */
	skipped: number;
}

/**
 * One page of YouTube's own comment search on a video (commentThreads.list with searchTerms, 1 unit), newest first,
 * SEARCH_PAGE_SIZE threads a page. Included replies that contain the search text follow their thread as reply cards.
 */
export async function searchVideoComments(
	request: CommentSearchRequest,
	apiKey: string,
	deadline: number
): Promise<CommentSearchPage> {
	const { videoId, query, pageToken } = validateSearchRequest(request);
	const params: Record<string, string> = {
		part: 'snippet,replies',
		videoId,
		searchTerms: query,
		order: 'time',
		textFormat: 'plainText',
		maxResults: String(SEARCH_PAGE_SIZE)
	};
	if (pageToken) params.pageToken = pageToken;
	const data = await getJson('commentThreads.list', apiUrl('commentThreads', params, apiKey), videoId, deadline);
	const next = data.nextPageToken;
	if (next !== undefined && (typeof next !== 'string' || !PAGE_TOKEN.test(next))) {
		console.error(`[comment-search] commentThreads.list for video ${videoId} returned a malformed nextPageToken`);
		throw new CommentSearchError('failed', 'nextPageToken is malformed');
	}
	const needle = query.toLowerCase();
	const comments: SearchComment[] = [];
	let skipped = 0;
	for (const item of data.items as unknown[]) {
		const thread = parseThread(item, videoId, needle);
		comments.push(...thread.cards);
		skipped += thread.skipped;
	}
	if (skipped > 0) console.warn(`[comment-search] commentThreads.list for video ${videoId}: skipped ${skipped} malformed item(s)`);
	return { comments, nextPageToken: typeof next === 'string' ? next : null, skipped };
}
