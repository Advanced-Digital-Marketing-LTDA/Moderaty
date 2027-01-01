import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, expectServedBy, rowsOf } from './migrationTestUtils';

const MIGRATION = '0022_audit_log_channel_comment_idx.sql';
const rows = await rowsOf(MIGRATION, 'audit_log');

afterEach(closeMigratedDbs);

test('the log keeps every entry, and a comment\'s entries in a channel are found without reading the channel\'s whole log', async () => {
	await fc.assert(
		fc.asyncProperty(rows, async (stored) => {
			const { client } = await expectOnlyAdds(MIGRATION, { audit_log: stored }, {});
			await expectServedBy(client, 'audit_log', 'audit_log_channel_comment_idx', 'channel_id=? AND comment_id=?');
			closeMigratedDbs();
		})
	);
});
