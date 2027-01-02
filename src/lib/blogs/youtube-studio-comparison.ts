import { INCLUDED_COMMENTS, MONTHLY_PLAN_USD } from '$lib/landing/cost';
import { TOP_UP_BUNDLES_COPY } from '$lib/landing/plans';

export const YOUTUBE_STUDIO_COMPARISON = {
	path: '/compare/youtube-studio-vs-moderaty/',
	title: 'YouTube Studio comment moderation vs Moderaty',
	description: "Compare YouTube Studio comment moderation with Moderaty: filters, rules, review, audit logs, digests, roles and costs, plus who doesn't need Moderaty."
} as const;

// Every YouTube Studio fact on the page was read from YouTube Help pages on this date.
export const YOUTUBE_STUDIO_RETRIEVED = '2026-12-12';

export const YOUTUBE_STUDIO_COMPARISON_EDITION = { updated: YOUTUBE_STUDIO_RETRIEVED, readingMinutes: 12 } as const;

export const YOUTUBE_STUDIO_COMPARISON_SECTIONS = [
	{ id: 'at-a-glance', title: 'YouTube Studio and Moderaty at a glance' },
	{ id: 'native-controls', title: "YouTube Studio's native comment controls" },
	{ id: 'comment-rules', title: 'Comment rules: blocked words vs Moderaty rules' },
	{ id: 'ai-scoring', title: 'How Moderaty scores what your rules miss' },
	{ id: 'review-and-history', title: 'Reviewing held comments and keeping a history' },
	{ id: 'feedback-digests', title: "Feedback digests vs YouTube's comment summaries" },
	{ id: 'moderators-and-roles', title: 'YouTube Studio moderators vs Moderaty roles' },
	{ id: 'coverage', title: 'What Moderaty covers' },
	{ id: 'who-may-not-need', title: 'Who may not need Moderaty' },
	{ id: 'when-you-need-software', title: 'When do you need YouTube comment moderation software?' },
	{ id: 'costs', title: 'Hosted vs self-hosted vs lifetime: what Moderaty costs' },
	{ id: 'sources', title: 'Source log' },
	{ id: 'faq', title: 'Frequently asked questions' }
] as const;

export const YOUTUBE_STUDIO_SOURCES = {
	commentSettings: { label: 'YouTube Help: Learn about comment settings', href: 'https://support.google.com/youtube/answer/9483359?hl=en' },
	reviewDesktop: { label: 'YouTube Help: Review and reply to comments (computer)', href: 'https://support.google.com/youtube/answer/9482367?hl=en&co=GENIE.Platform%3DDesktop' },
	reviewMobile: { label: 'YouTube Help: Review and reply to comments (mobile)', href: 'https://support.google.com/youtube/answer/9482367?hl=en' },
	moderateAndroid: { label: 'YouTube Help: Moderate comments (Android)', href: 'https://support.google.com/youtube/answer/15535966?hl=en&co=GENIE.Platform%3DAndroid' },
	moderateDesktop: { label: 'YouTube Help: Moderate comments (computer)', href: 'https://support.google.com/youtube/answer/15535966?hl=en&co=GENIE.Platform%3DDesktop' },
	channelPermissions: { label: 'YouTube Help: Channel permissions', href: 'https://support.google.com/youtube/answer/9481328?hl=en' },
	liveChat: { label: 'YouTube Help: Moderate live chat', href: 'https://support.google.com/youtube/answer/9826490?hl=en' },
	notShowing: { label: "YouTube Help: Comments that aren't showing", href: 'https://support.google.com/youtube/answer/13209064?hl=en&co=GENIE.Platform%3DDesktop' },
	navigateStudio: { label: 'YouTube Help: Navigate YouTube Studio', href: 'https://support.google.com/youtube/answer/6060318' },
	moderationSettingsAndroid: { label: 'YouTube Help: Moderation settings (Android)', href: 'https://support.google.com/youtube/answer/16622701?hl=en&co=GENIE.Platform%3DAndroid' }
} as const;

export const COMPARISON_ROWS = [
	{
		topic: 'When it acts',
		studio: 'Before a comment is public. Held comments stay hidden until you approve them.',
		moderaty: "After a comment is published. The comment stays public until YouTube confirms Moderaty's action."
	},
	{
		topic: 'Comment filters',
		studio: 'None, Basic, Strict or Hold all, set per video. Basic and Strict use AI to hold potentially inappropriate comments.',
		moderaty: 'Works alongside these. Keep Basic or Strict on.'
	},
	{
		topic: 'Rules',
		studio: 'Blocked words, blocked links, hidden users and approved users, set for the whole channel.',
		moderaty: "Keyword, regex and blocked-user rules. You pick each rule's action: hold, reject, delete or ban."
	},
	{
		topic: 'Trusted viewers',
		studio: 'Approved users skip the word, link and inappropriate-content filters.',
		moderaty: 'Up to 100 protected handles per channel skip rules and AI, and Moderaty approves their comments.'
	},
	{
		topic: 'AI judgment',
		studio: 'Basic and Strict hold potentially inappropriate comments.',
		moderaty: 'OpenAI moderation scores across 13 categories, a prompt-injection screen and an optional tone pass.'
	},
	{
		topic: 'Review',
		studio: 'Held and Published tabs. Approve, remove, report or hide the user. Held comments stay up to 60 days.',
		moderaty: 'A review queue for borderline scores, screening flags and scoring errors. Approve, reject, delete or ban.'
	},
	{
		topic: 'Action history',
		studio: 'Held and Published tabs sort comments by status. Search covers the last 90 days.',
		moderaty: 'An audit log of every action, with its reason and whether a person or the system took it. Undo holds and rejects from the log.'
	},
	{
		topic: 'Audience feedback',
		studio: 'AI comment summaries and comment topics.',
		moderaty: 'Optional, read-only digests of recurring questions, criticism, corrections and requests.'
	},
	{
		topic: 'Permissions',
		studio: 'Channel permissions, plus standard and managing comment moderators.',
		moderaty: 'Owner, admin and member roles for each team.'
	},
	{
		topic: 'Live chat',
		studio: 'Blocked words, held messages, slow mode, timeouts and chat moderators.',
		moderaty: 'Not covered.'
	},
	{
		topic: 'Cost',
		studio: 'Built into YouTube Studio.',
		moderaty: `Self-hosted $0 from Moderaty for noncommercial use, hosted $${MONTHLY_PLAN_USD} a month, or lifetime $49 once.`
	}
] as const;

export const SCORE_BANDS = [
	{ score: '0.95 or higher', outcome: 'Rejects the comment and bans the author on YouTube' },
	{ score: '0.76 to 0.94', outcome: 'Deletes the comment' },
	{ score: '0.51 to 0.75', outcome: 'Holds it on YouTube and adds it to your review queue' },
	{ score: '0.50 or lower', outcome: 'Leaves it published' }
] as const;

export const UNDO_ROWS = [
	{ action: 'Hold', undo: 'Yes, from the audit log' },
	{ action: 'Reject', undo: 'Yes, from the audit log' },
	{ action: 'Ban', undo: 'You can restore the comment. Moderaty cannot lift the ban.' },
	{ action: 'Delete', undo: 'No. Deletion is permanent.' }
] as const;

// Moderaty's monthly price and allowance come from the plan constants, so this page cannot drift from the pricing page.
export const MODERATY_OPTIONS = [
	{
		name: 'Self-hosted',
		price: '$0 from Moderaty',
		alsoPay: 'Your hosting and your OpenAI API usage',
		get: 'The source-available software for noncommercial use under PolyForm Noncommercial 1.0.0. You run and update it.'
	},
	{
		name: 'Hosted monthly',
		price: `$${MONTHLY_PLAN_USD} a month`,
		alsoPay: 'Top-up credits, only if you need more',
		get: `${INCLUDED_COMMENTS} AI classifications a month, shared by moderation scoring and feedback digests. Unused allowance does not carry over.`
	},
	{
		name: 'Top-up credits',
		price: TOP_UP_BUNDLES_COPY,
		alsoPay: '',
		get: 'Purchased credits stay on your balance until you use them.'
	},
	{
		name: 'Lifetime',
		price: '$49 once, limited to 1,000 places',
		alsoPay: 'Your OpenAI API usage',
		get: 'Hosted Moderaty with unlimited moderated comments, scored on your own OpenAI key.'
	}
] as const;
