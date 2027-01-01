import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { channelsOf, closeMigratedDbs, expectOnlyAdds, expectServedBy, insertRow, linked, rowsIn, rowsOf, textArb } from './migrationTestUtils';

const MIGRATION = '0042_feedback_history.sql';
const channels = await channelsOf(MIGRATION);
const audit = await rowsOf(MIGRATION, 'audit_log', { action: fc.constantFrom('dry-run', 'hold') });

afterEach(closeMigratedDbs);

test('only a preview still under way counts as the channel\'s used preview, whatever its log says', async () => {
	await fc.assert(
		fc.asyncProperty(channels, audit, async (stored, log) => {
			const { created } = await expectOnlyAdds(MIGRATION, { channels: stored, audit_log: linked(log, 'channel_id', stored) }, {
				channels: ({ dry_run_boundary: preview = null }) => ({ moderation_dry_run_used_at: preview, feedback_dry_run_used_at: null, feedback_history_boundary: null, feedback_history_page_token: null })
			});
			expect(created).toEqual(['feedback_history_comments']);
			closeMigratedDbs();
		})
	);
});

test('a past comment is kept once, found by channel, and never with its author', async () => {
	await fc.assert(
		fc.asyncProperty(textArb, textArb, textArb, async (id, channel, text) => {
			const unused = { moderation_dry_run_used_at: null, feedback_dry_run_used_at: null, feedback_history_boundary: null, feedback_history_page_token: null };
			const { client } = await expectOnlyAdds(MIGRATION, {}, { channels: unused });
			const comment = { id, channel_id: channel, text, published_at: 'today' };
			await insertRow(client, 'feedback_history_comments', comment);
			expect(await rowsIn(client, 'feedback_history_comments')).toEqual([comment]);
			await expect(insertRow(client, 'feedback_history_comments', { ...comment, text: 'other', channel_id: 'other' })).rejects.toThrow(/UNIQUE/);
			await insertRow(client, 'feedback_history_comments', { ...comment, id: `${id}+` });
			await expectServedBy(client, 'feedback_history_comments', 'feedback_history_comments_channel_idx', 'channel_id=?');
			closeMigratedDbs();
		})
	);
});
