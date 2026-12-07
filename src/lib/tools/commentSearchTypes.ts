/** Shapes the comment searcher passes from the server to the page. Nothing here is stored. */

export interface SearchVideo {
	id: string;
	title: string;
	channelTitle: string;
	thumbnailUrl: string | null;
	viewCount: number | null;
	commentCount: number | null;
	/** YouTube sends no comment count when the creator turned comments off. */
	commentsDisabled: boolean;
}

export interface SearchComment {
	id: string;
	isReply: boolean;
	author: string;
	avatarUrl: string | null;
	publishedAt: string;
	text: string;
	likeCount: number | null;
	/** Replies on a top-level comment; null on replies and when YouTube leaves it out. */
	replyCount: number | null;
	url: string;
}

export type SearchFailureKind =
	| 'invalid_link'
	| 'invalid_query'
	| 'video_unavailable'
	| 'comments_disabled'
	| 'no_comments'
	| 'youtube_refused'
	| 'quota_exhausted'
	| 'rate_limited'
	| 'not_configured'
	| 'failed';

export interface SearchFailure {
	kind: SearchFailureKind;
	/** Seconds until the visitor can search again; set only when kind is 'rate_limited'. */
	retryAfterSeconds?: number;
}

export interface CommentPageResponse {
	comments: SearchComment[];
	nextPageToken: string | null;
}

/** What the page shows for the address's `?v=` and `&q=`. Null on the bare page. */
export interface SearchState {
	/** What the visitor entered as the video, shown back in the box when it isn't a link. */
	input: string;
	video: SearchVideo | null;
	query: string | null;
	results: CommentPageResponse | null;
	failure: SearchFailure | null;
}
