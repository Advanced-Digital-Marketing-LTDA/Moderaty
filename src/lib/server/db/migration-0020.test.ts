import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, expectServedBy, insertRow, rowsIn, rowsOf, textArb } from './migrationTestUtils';

const MIGRATION = '0020_harsh_lila_cheney.sql';
const audit = await rowsOf(MIGRATION, 'audit_log');

afterEach(closeMigratedDbs);

test('past log entries name nobody, and a channel can list handles that are found by channel', async () => {
	await fc.assert(
		fc.asyncProperty(audit, textArb, textArb, async (stored, channel, handle) => {
			const { client, created } = await expectOnlyAdds(MIGRATION, { audit_log: stored }, { audit_log: { author_handle: null } });
			expect(created).toEqual(['channel_allowed_handles']);
			await insertRow(client, 'channel_allowed_handles', { channel_id: channel, handle });
			const [listed] = await rowsIn(client, 'channel_allowed_handles');
			expect(listed).toMatchObject({ channel_id: channel, handle });
			expect(Date.parse(String(listed.created_at))).toBeGreaterThan(Date.now() - 60_000);
			await expect(insertRow(client, 'channel_allowed_handles', { channel_id: channel })).rejects.toThrow(/NOT NULL/);
			await expect(insertRow(client, 'channel_allowed_handles', { handle })).rejects.toThrow(/NOT NULL/);
			await expectServedBy(client, 'channel_allowed_handles', 'channel_allowed_handles_channel_idx', 'channel_id=?');
			closeMigratedDbs();
		})
	);
});
