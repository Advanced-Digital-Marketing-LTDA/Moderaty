export const SECURITY_PAGE = {
	path: '/security/',
	title: 'Moderaty security and data access',
	metaTitle: 'Security and YouTube data access',
	description: 'What Moderaty can access on your YouTube channel, how to connect and disconnect it, what we store and for how long, and who on your team can do what.'
} as const;

export const SECURITY_PAGE_UPDATED = { iso: '2026-12-29', label: 'December 29, 2026' } as const;

export const SECURITY_PAGE_SECTIONS = [
	{ id: 'connect', title: 'Connect your YouTube channel' },
	{ id: 'youtube-permission', title: 'What the YouTube permission covers' },
	{ id: 'stored-data', title: 'What Moderaty stores' },
	{ id: 'shared-data', title: 'Where comment text goes' },
	{ id: 'controls', title: 'How we protect access' },
	{ id: 'team-roles', title: 'Who on your team can do what' },
	{ id: 'disconnect', title: 'Disconnect and erase' },
	{ id: 'questions', title: 'Questions' }
] as const;
