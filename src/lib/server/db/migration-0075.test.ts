import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { channelsOf, closeMigratedDbs, expectOnlyAdds, rowsOf } from './migrationTestUtils';

const MIGRATION = '0075_reply_moderation_columns.sql';
const channels = await channelsOf(MIGRATION);
const comments = await rowsOf(MIGRATION, 'comments');

afterEach(closeMigratedDbs);

test('reply moderation starts off on every channel and no stored comment counts as a reply', async () => {
	await fc.assert(
		fc.asyncProperty(channels, comments, async (stored, written) => {
			await expectOnlyAdds(MIGRATION, { channels: stored, comments: written }, {
				channels: { moderate_replies_since: null, reply_sweep_boundary: null, reply_sweep_page_token: null, reply_sweep_last_at: null, reply_sweep_shortfall: null },
				comments: { parent_id: null }
			});
			closeMigratedDbs();
		})
	);
});
