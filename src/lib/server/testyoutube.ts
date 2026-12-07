// Test support: YouTube Data API responses for the comment finder, shared by the client, endpoint and page tests.

export const TEST_VIDEO_ID = 'jNQXAC9IVRw';

export function youtubeJson(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function youtubeError(status: number, reason: string): Response {
	return youtubeJson({ error: { code: status, message: 'refused', errors: [{ reason }] } }, status);
}

export const videoItem = (overrides: Record<string, unknown> = {}) => ({
	id: TEST_VIDEO_ID,
	snippet: {
		title: 'Me at the zoo',
		channelTitle: 'jawed',
		thumbnails: { medium: { url: 'https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg' } }
	},
	statistics: { viewCount: '450409076', commentCount: '10642830' },
	...overrides
});

export function commentItem(id: string, text: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		snippet: {
			textDisplay: text,
			authorDisplayName: `@author-${id}`,
			authorProfileImageUrl: `https://yt3.ggpht.com/${id}=s48`,
			publishedAt: '2026-12-06T10:00:00Z',
			likeCount: 3,
			...extra
		}
	};
}

export function threadItem(id: string, text: string, replies: unknown[] = [], totalReplyCount = replies.length) {
	return { id, snippet: { topLevelComment: commentItem(id, text), totalReplyCount }, replies: { comments: replies } };
}

/** A videos.list response holding one video. */
export const videoList = (overrides: Record<string, unknown> = {}) => youtubeJson({ items: [videoItem(overrides)] });

/** A commentThreads.list response. */
export const threadList = (items: unknown[], nextPageToken?: string) =>
	youtubeJson({ items, ...(nextPageToken ? { nextPageToken } : {}) });
