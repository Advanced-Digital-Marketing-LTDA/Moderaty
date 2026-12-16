export const OPENAI_KEY_GUIDE = {
	path: '/guides/openai-api-key-for-moderaty/',
	title: 'How to add your OpenAI API key to Moderaty Lifetime',
	// The tab, search and social title; the headline above stays the full how-to.
	metaTitle: 'OpenAI API key for Moderaty: setup and costs',
	description: 'Get an OpenAI API key and add it to Moderaty Lifetime on the Team page. OpenAI bills you separately, and what you pay depends on how many comments reach the AI.'
} as const;

// Recheck OpenAI prices before you publish and on each update, because they change.
export const OPENAI_KEY_GUIDE_EDITION = { updated: '2026-12-12', readingMinutes: 5 } as const;

export const OPENAI_KEY_GUIDE_SECTIONS = [
	{ id: 'before-you-start', title: 'Before you start' },
	{ id: 'openai-billing', title: 'Step 1: Set up billing on the OpenAI API platform' },
	{ id: 'create-key', title: 'Step 2: Create an OpenAI API key' },
	{ id: 'add-key', title: 'Step 3: Add the key in Moderaty' },
	{ id: 'change-key', title: 'Change or remove the key' },
	{ id: 'costs', title: 'What it costs' },
	{ id: 'faq', title: 'FAQ' },
	{ id: 'about-the-author', title: 'About the author' }
] as const;
