import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, databaseBefore, expectOnlyAdds, expectServedBy, insertRow, MIGRATION_FILES, rowsIn, rowsOf, runMigration, tableStates, textArb } from './migrationTestUtils';

const SCAN_STATE = '0000_add_channel_scan_state.sql';
const ACTIONS = '0001_add_moderation_actions.sql';
const channels = await rowsOf(SCAN_STATE, 'channels');
const laterChannels = await rowsOf(ACTIONS, 'channels');

afterEach(closeMigratedDbs);

test('channels from before the first migration are kept, none in the middle of a scan', async () => {
	await fc.assert(
		fc.asyncProperty(channels, async (stored) => {
			await expectOnlyAdds(SCAN_STATE, { channels: stored }, { channels: { next_page_token: null, scan_cursor: null } });
			closeMigratedDbs();
		})
	);
});

test('a comment has one action at a time, never attempted at first, found by channel and state', async () => {
	await fc.assert(
		fc.asyncProperty(laterChannels, fc.record({ comment_id: textArb, channel_id: textArb, action: textArb, reason: textArb, state: textArb }), async (stored, action) => {
			const { client, created } = await expectOnlyAdds(ACTIONS, { channels: stored }, {});
			expect(created).toEqual(['moderation_actions']);
			await insertRow(client, 'moderation_actions', action);
			const [kept] = await rowsIn(client, 'moderation_actions');
			expect(kept).toMatchObject({ ...action, last_attempt_at: null, last_manual_retry_at: null });
			expect(Date.parse(String(kept.created_at))).toBeGreaterThan(Date.now() - 60_000);
			await expect(insertRow(client, 'moderation_actions', action)).rejects.toThrow(/UNIQUE/);
			await expectServedBy(client, 'moderation_actions', 'moderation_actions_channel_state_idx', 'channel_id=? AND state=?');
			closeMigratedDbs();
		})
	);
});

test('no migration takes a CHECK rule away from a table it keeps', async () => {
	const client = await databaseBefore(MIGRATION_FILES[0]);
	let before = await tableStates(client);
	let compared = 0;
	for (const file of MIGRATION_FILES) {
		await runMigration(client, file);
		const after = await tableStates(client);
		for (const [table, old] of Object.entries(before)) {
			if (!after[table]) continue;
			expect(after[table].checks, `CHECK rules of ${table} after ${file}`).toEqual(expect.arrayContaining(old.checks));
			compared += old.checks.length;
		}
		before = after;
	}
	expect(compared).toBeGreaterThan(0);
});
