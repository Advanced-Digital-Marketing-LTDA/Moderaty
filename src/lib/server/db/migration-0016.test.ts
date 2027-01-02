import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, expectServedBy, migrated, rowsOf } from './migrationTestUtils';

const MIGRATION = '0016_audit_log_channel_action_idx.sql';
const audit = await rowsOf(MIGRATION, 'audit_log');

afterEach(closeMigratedDbs);

test('the log keeps every entry', async () => {
	await fc.assert(
		fc.asyncProperty(audit, async (stored) => {
			await expectOnlyAdds(MIGRATION, { audit_log: stored }, {});
			closeMigratedDbs();
		})
	);
});

test('a channel\'s log, and its entries of one kind, are found without reading the whole log', async () => {
	await fc.assert(
		fc.asyncProperty(audit, async (stored) => {
			const client = await migrated(MIGRATION, { audit_log: stored });
			await expectServedBy(client, 'audit_log', 'audit_log_channel_action_idx', 'channel_id=? AND action=?');
			await expectServedBy(client, 'audit_log', 'audit_log_channel_action_idx', 'channel_id=?');
			closeMigratedDbs();
		})
	);
});
