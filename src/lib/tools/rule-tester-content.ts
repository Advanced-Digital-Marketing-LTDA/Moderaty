import type { RuleDraft, SampleComment } from './ruleTesterContract';

export const YOUTUBE_RULE_TESTER = {
	path: '/tools/youtube-comment-rule-tester/',
	title: 'YouTube comment rule tester',
	description: 'Test keyword, regex and blocked-user rules on sample YouTube comments. Free, no sign-in. See which rule matches and what Moderaty would do.'
} as const;

export const YOUTUBE_RULE_TESTER_SECTIONS = [
	{ id: 'tester', title: 'Test your rules' },
	{ id: 'read-the-results', title: 'How to read the results' },
	{ id: 'rule-types', title: 'Which rule type to use' },
	{ id: 'which-rule-wins', title: 'Which rule wins' },
	{ id: 'your-channel', title: 'Try it on your real comments' }
] as const;

// Fictional examples, labelled as such on the page.
export const EXAMPLE_RULES: readonly RuleDraft[] = [
	{ type: 'keyword', pattern: 'crypto', action: 'reject' },
	{ type: 'regex', pattern: String.raw`sub\s*(4|for)\s*sub`, action: 'hold' }
];

export const EXAMPLE_COMMENTS: readonly SampleComment[] = [
	{ text: 'I turned $50 into a yacht with crypto. Ask me how.', authorChannelId: '' },
	{ text: 'Nice video! Sub 4 sub?', authorChannelId: '' },
	{ text: 'Ackchyually, the capital of Australia is Canberra.', authorChannelId: '' }
];
