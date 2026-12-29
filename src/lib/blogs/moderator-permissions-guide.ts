export const MODERATOR_PERMISSIONS_GUIDE = {
	path: '/help/youtube-moderator-permissions/',
	title: "Why can't my YouTube moderator hide a user?",
	metaTitle: "YouTube moderator can't hide a user? Fix it",
	description: 'YouTube lets every comment moderator hide users. Find out why the option is missing and compare owner and moderator permissions, live chat included.'
} as const;

// Every YouTube fact on the page was read from YouTube's own pages on this date.
export const MODERATOR_PERMISSIONS_GUIDE_EDITION = { updated: '2026-12-29', readingMinutes: 5 } as const;

export const MODERATOR_PERMISSIONS_GUIDE_SECTIONS = [
	{ id: 'fix-it', title: 'Check these six things' },
	{ id: 'comment-permissions', title: 'Video comment permissions' },
	{ id: 'live-chat-permissions', title: 'Live chat permissions' },
	{ id: 'channel-roles', title: "Channel roles aren't moderators" },
	{ id: 'what-hiding-does', title: 'What hiding a user does' },
	{ id: 'owner-hide', title: 'Hide the user yourself' },
	{ id: 'get-support', title: 'Still stuck? Get support' },
	{ id: 'moderaty', title: 'Where Moderaty fits' },
	{ id: 'about-the-author', title: 'About the author' }
] as const;

export const MODERATOR_PERMISSIONS_SOURCES = {
	comments: { label: 'Moderate comments', href: 'https://support.google.com/youtube/answer/15535966?hl=en&co=GENIE.Platform%3DAndroid' },
	commentsDesktop: { label: 'the computer version of that page', href: 'https://support.google.com/youtube/answer/15535966?hl=en&co=GENIE.Platform%3DDesktop' },
	liveChat: { label: 'Moderate live chat', href: 'https://support.google.com/youtube/answer/9826490?hl=en' },
	liveChatTools: { label: 'How to use moderation tools for live chat', href: 'https://support.google.com/youtube/answer/10888907?hl=en' },
	hide: { label: 'Hide or unhide users from your channel', href: 'https://support.google.com/youtube/answer/9482361?hl=en' },
	channelPermissions: { label: 'channel permissions', href: 'https://support.google.com/youtube/answer/9481328?hl=en' },
	api: { label: 'developer documentation', href: 'https://developers.google.com/youtube/v3/docs/comments/setModerationStatus' },
	community: { label: 'YouTube Community', href: 'https://support.google.com/youtube/community' }
} as const;
