import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, insertRow, migrated, rowsIn, rowsOf } from './migrationTestUtils';

const MIGRATION = '0072_protected_handles_memory_only.sql';
const handles = await rowsOf(MIGRATION, 'channel_allowed_handles', { channel_id: fc.constantFrom('one', 'two'), handle: fc.constantFrom('ann', 'ben') });

afterEach(closeMigratedDbs);

test('each channel keeps the newest entry of each handle, without the account behind it, and refuses it twice', async () => {
	await fc.assert(
		fc.asyncProperty(handles, async (stored) => {
			const client = await migrated(MIGRATION, { channel_allowed_handles: stored });
			const newest = stored.filter((entry) => !stored.some((other) => other.channel_id === entry.channel_id && other.handle === entry.handle && Number(other.id) > Number(entry.id)));
			const kept = await rowsIn(client, 'channel_allowed_handles');
			expect(kept).toHaveLength(newest.length);
			expect(kept).toEqual(expect.arrayContaining(newest.map(({ resolved_channel_id: _account, ...entry }) => entry)));
			for (const { channel_id, handle } of newest) {
				await expect(insertRow(client, 'channel_allowed_handles', { channel_id, handle })).rejects.toThrow(/UNIQUE/);
				await insertRow(client, 'channel_allowed_handles', { channel_id: `another ${String(channel_id)}`, handle });
			}
			expect((await client.execute('PRAGMA table_info(channel_allowed_handles)')).rows.map((column) => column.name)).not.toContain('resolved_channel_id');
			closeMigratedDbs();
		})
	);
});
