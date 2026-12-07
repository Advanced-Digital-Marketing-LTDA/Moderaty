import type { FaqEntry } from '$lib/landing/faq';
import type { SearchFailureKind } from '$lib/tools/commentSearchTypes';
import { COMMENT_SEARCH_LIMIT_COPY, COMMENT_SEARCH_VIDEO_ALLOWANCE } from '$lib/tools/commentSearchLimits';

export const YOUTUBE_COMMENT_SEARCHER = {
	path: '/tools/youtube-comment-searcher/',
	title: 'YouTube Comment Finder & Viewer',
	metaTitle: 'YouTube Comment Finder & Viewer, Free',
	description:
		'Free YouTube comment finder. Paste a public video or Short link and search its comments by keyword, phrase or @mention. No sign-in, no extension.',
	subtitle: 'Search the comments on any public YouTube video, from the gems to the Edge Lord.'
} as const;

/** The signed-in dashboard's copy of the finder. */
export const APP_COMMENT_FINDER_PATH = '/comment-finder';

/** The address that loads a video, and a search when there is one, on the public page or the dashboard's. */
export function searchHref(videoId: string | null, query: string | null = null, basePath: string = YOUTUBE_COMMENT_SEARCHER.path): string {
	const params = new URLSearchParams();
	if (videoId) params.set('v', videoId);
	if (videoId && query) params.set('q', query);
	const search = params.toString();
	return search ? `${basePath}?${search}` : basePath;
}

export const SEARCH_BOX_COPY = {
	urlLabel: 'YouTube video link',
	urlPlaceholder: 'Paste a YouTube video link...',
	pasteLabel: 'Paste video link from clipboard',
	loadLabel: 'Load video',
	searchLabel: 'Search the comments',
	searchPlaceholder: (title: string) => `Search comments in "${title}"...`,
	searchButton: 'Search YouTube comments',
	searching: 'Searching...',
	copyLink: 'Copy link',
	linkCopied: 'Link copied',
	loadMore: 'Load more comments',
	loadingMore: 'Loading more comments...',
	reply: 'Reply',
	seeOnYoutube: 'See on YouTube',
	showMore: 'Show more',
	showLess: 'Show less',
	showMoreLabel: (author: string) => `Show all of the comment by ${author}`,
	showLessLabel: (author: string) => `Show less of the comment by ${author}`,
	clearVideo: (title: string) => `Clear video ${title}`,
	resultsFor: (count: number, query: string) => `${count} ${count === 1 ? 'comment' : 'comments'} matching "${query}" so far`
} as const;

export const TOAST_COPY = {
	pasted: 'Pasted from clipboard',
	pastedNotUrl: 'Pasted, but that isn’t a YouTube link',
	clipboardEmpty: 'Your clipboard is empty',
	clipboardUnsupported: 'This browser can’t read the clipboard. Paste with Ctrl+V or Cmd+V.',
	clipboardFailed: 'Couldn’t read the clipboard. Paste with Ctrl+V or Cmd+V.',
	copyFailed: 'Couldn’t copy the link. Copy it from the address bar.',
	dismiss: 'Dismiss message'
} as const;

/** The box each failure shows. `{minutes}` is filled in for the rate limit. */
export const FAILURE_COPY: Record<SearchFailureKind | 'no_match', { title: string; body: string }> = {
	invalid_link: {
		title: 'That isn’t a YouTube video link',
		body: 'Paste a link from YouTube’s address bar or Share menu, or an 11-character video ID.'
	},
	invalid_query: { title: 'Check your search', body: 'Type between 1 and 200 characters.' },
	video_unavailable: {
		title: 'Video unavailable',
		body: 'It’s deleted or private. Unlisted videos work, so double-check the link.'
	},
	comments_disabled: {
		title: 'Comments are turned off',
		body: 'The creator turned off comments on this video, so there’s nothing to search.'
	},
	no_comments: { title: 'No comments yet', body: 'This video has no comments. Not even a “first”.' },
	no_match: { title: 'No comments found', body: 'No comments on this video match your search.' },
	youtube_refused: {
		title: 'Couldn’t load comments',
		body: 'YouTube wouldn’t return comments for this video. Try a different one.'
	},
	quota_exhausted: {
		title: 'Out of YouTube quota for today',
		body: 'The finder used up its daily YouTube allowance. It resets at midnight Pacific time.'
	},
	rate_limited: {
		title: 'Too many searches',
		body: `${COMMENT_SEARCH_LIMIT_COPY}. You can search again in {minutes}.`
	},
	not_configured: {
		title: 'The finder isn’t set up',
		body: 'This server has no YouTube API key, so searches can’t run.'
	},
	video_limit: {
		title: 'That’s today’s videos',
		body: 'You’ve searched all the videos you get today. Searches on those videos still work, and the count resets at midnight Pacific.'
	},
	failed: { title: 'Something went wrong', body: 'The search didn’t finish. Try again in a moment.' }
};

/** Replaces the link box once the day's videos are used up. */
export const VIDEO_LIMIT_COPY = {
	visitorTitle: `That’s your ${COMMENT_SEARCH_VIDEO_ALLOWANCE.visitor} free videos for today`,
	visitorBody: `Without an account you get ${COMMENT_SEARCH_VIDEO_ALLOWANCE.visitor} videos a day. Sign up and you get ${COMMENT_SEARCH_VIDEO_ALLOWANCE.free} more each day, and the count resets at midnight Pacific.`,
	signUp: 'Sign up to Moderaty to search more',
	freeTitle: `That’s your ${COMMENT_SEARCH_VIDEO_ALLOWANCE.free} account videos for today`,
	freeBody: `A paid plan gets you ${COMMENT_SEARCH_VIDEO_ALLOWANCE.paid} videos a day. The free count resets at midnight Pacific.`,
	buy: 'Buy Moderaty to search more',
	accountTitle: `That’s your ${COMMENT_SEARCH_VIDEO_ALLOWANCE.paid} videos for today`,
	accountBody: 'The count resets at midnight Pacific. Searches on the videos you already loaded still work.'
} as const;

export const RATE_LIMIT_MODAL = {
	title: 'Too many requests',
	body: 'Give it a minute. You can search again in {minutes}. If this looks wrong, tell us.',
	contact: 'Contact us',
	dismiss: 'Not now'
} as const;

/** Shown once per browser session, after the first results on a busy video. */
export const UPSELL_MODAL = {
	minViews: 10_000,
	minComments: 20,
	sessionKey: 'moderaty-comment-search-upsell-shown',
	title: 'Trolls in your own comments?',
	body: 'Moderaty checks new comments on your channel against your rules first and AI scoring second, then holds, hides or deletes what you choose.',
	bullets: ['Your rules swing first, AI second', 'Held comments wait in your review queue', 'Every action lands in your activity log'],
	cta: 'Run a free moderation preview',
	trust: 'The preview is a dry run. It changes nothing on YouTube.',
	dismiss: 'Not now'
} as const;

export const PROMO_COPY = {
	title: 'Is your own comment section a mess?',
	body: 'If it’s your channel, a free moderation preview shows what your rules would hold, hide or bonk among recent top-level comments.',
	primary: { label: 'Run a free moderation preview', href: '/login' },
	secondary: { label: 'See how Moderaty works', href: '/how-it-works/' },
	meta: 'The preview is a dry run: nothing changes on YouTube. Each hosted account gets one free preview.'
} as const;

export const SEARCHER_SECTIONS = {
	explainer: {
		title: 'YouTube comment finder and comment viewer',
		paragraphs: [
			'Paste a link to any public YouTube video or Short, type a word, a phrase or an @mention, and you get the matching comments with who wrote them and when.',
			'It works as a comment viewer too. Each result shows the comment, its author, when it was posted, its likes and replies, and a link to it on YouTube. That works on videos you don’t own, which YouTube Studio can’t do. It’s free, with no sign-in, no API key of your own and no browser extension, and it works the same on a video or a Short.'
		]
	},
	howToFind: {
		id: 'how-to-find',
		title: 'How do I find a YouTube comment?',
		intro: 'Paste the video link and search by keyword. The author and time sit on every result, so you can scan who said what.',
		steps: [
			'Copy the video link from YouTube’s address bar or Share menu',
			'Paste it into the comment finder',
			'Type a keyword, phrase or @mention to find the matching comments on that video'
		]
	},
	keyword: {
		title: 'How to search YouTube comments by keyword',
		paragraphs: [
			'YouTube has no search box for the comments on someone else’s video. YouTube Studio searches comments on your own channel and videos only.',
			'This finder works on any public video or Short. Search a keyword, a phrase or an @mention to see who tagged whom. Results come from YouTube’s own comment search, newest first.'
		]
	},
	tools: {
		title: 'Need more free YouTube tools?',
		lead: 'Try the',
		link: { label: 'YouTube money calculator', href: '/tools/youtube-money-calculator/' },
		tail: 'to turn your monthly views and RPM into daily, monthly and yearly earnings.'
	},
	why: {
		title: 'Why use this YouTube comment finder?',
		body: 'It does one job: finding the comment you’re after on any public video, not only your own. Creators tracking down feedback, marketers checking brand mentions and anyone hunting the Ackchyually Guy who corrected the thumbnail get there faster than scrolling.'
	},
	signup: {
		title: 'Want this on your own channel?',
		body: 'Moderaty moderates your own comments: your rules swing first, AI scoring second, and you decide what gets held for review, hidden or deleted. Every action is logged.',
		cta: { label: 'Sign up', href: '/login' }
	}
} as const;

export const SEARCHER_FAQ: FaqEntry[] = [
	{
		q: 'How do I find a specific comment on a YouTube video?',
		a: 'Paste the video link in the box at the top, then type a word, phrase, @handle, hashtag or emoji you remember from it. You get the matching comments newest first, on any public video or Short, yours or not.'
	},
	{
		q: 'Is the YouTube comment finder free?',
		a: `Yes, and you don’t need an account. Without one you get ${COMMENT_SEARCH_VIDEO_ALLOWANCE.visitor} videos a day. A free Moderaty account adds ${COMMENT_SEARCH_VIDEO_ALLOWANCE.free} more a day, and a paid plan gets ${COMMENT_SEARCH_VIDEO_ALLOWANCE.paid}. The count resets at midnight Pacific, and searching a video you already loaded again doesn’t use up another one. ${COMMENT_SEARCH_LIMIT_COPY}, counting each video you load and each page of results.`
	},
	{
		q: 'Can I search YouTube comments by keyword?',
		a: 'Yes. Your keyword goes to YouTube’s own comment search, so YouTube decides what counts as a match, and only public comments show up. If a long phrase finds nothing, try one distinctive word from it.'
	},
	{
		q: 'Can I find comments left by a specific user?',
		a: 'Not by author. Searching an @handle or a name finds comments that mention it as text, so you’ll catch the Brigadier tagging his friends, not a list of everything he wrote.'
	},
	{
		q: 'Does the YouTube comment finder support Shorts?',
		a: 'Yes. Paste the Shorts link, or any youtube.com or youtu.be link to the video.'
	},
	{
		q: 'How many comments can I search?',
		a: `All of them. There’s no cap per video: results load as you scroll, 20 comment threads at a time plus the matching replies inside them, until YouTube runs out of matches. ${COMMENT_SEARCH_LIMIT_COPY}.`
	}
];
