// Synthetic provider responses. Handle lookup returns channel IDs.
// Comment snippets intentionally contain no invented authorHandle field.
export const channelId = 'UCsynthetic_moderaty_owner';
export const protectedAuthorId = 'UCsynthetic_protected_author';
export const controlAuthorId = 'UCsynthetic_control_author';
export const protectedHandle = '@protected_creator';
export const protectedDisplayName = 'Protected Creator';
export const controlDisplayName = 'Unprotected Creator';
export const banKeyword = 'synthetic-ban-trigger';

export const authorChannels = {
	items: [
		{ id: protectedAuthorId, snippet: { title: protectedDisplayName, customUrl: protectedHandle } },
		{ id: controlAuthorId, snippet: { title: controlDisplayName, customUrl: '@unprotected_creator' } }
	]
};

// A second customer's channel. The same two authors comment there, under ids of their own.
export const otherChannelId = 'UCsynthetic_other_customer';

export function commentPage(forChannel = channelId) {
	const publishedAt = new Date().toISOString();
	const prefix = forChannel === channelId ? '' : 'other-';
	return {
		items: [
			[`${prefix}protected-comment`, protectedAuthorId, protectedDisplayName],
			[`${prefix}control-comment`, controlAuthorId, controlDisplayName]
		].map(([id, authorChannelId, authorDisplayName]) => ({
			id: `thread-${id}`,
			snippet: {
				videoId: 'synthetic-video',
				topLevelComment: {
					id,
					snippet: {
						videoId: 'synthetic-video', authorChannelId: { value: authorChannelId },
						authorDisplayName, authorChannelUrl: `https://www.youtube.com/channel/${authorChannelId}`,
						textDisplay: banKeyword, publishedAt
					}
				}
			}
		}))
	};
}
