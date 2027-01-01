import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { channelsOf, closeMigratedDbs, databaseBefore, expectOnlyAdds, expectTenancyContract, rowsIn, rowsOf, runMigration } from './migrationTestUtils';

const MIGRATION = '0013_channels_org_contract.sql';
const legal = await channelsOf(MIGRATION);
const any = await rowsOf(MIGRATION, 'channels');

afterEach(closeMigratedDbs);

test('every channel survives the rebuild whole, and from then on none can have an owner without a team', async () => {
	await fc.assert(
		fc.asyncProperty(legal, async (stored) => {
			const { client } = await expectOnlyAdds(MIGRATION, { channels: stored }, {});
			await expectTenancyContract(client);
			const settled = await rowsIn(client, 'channels');
			if (stored.some((channel) => channel.user_id !== null)) {
				await expect(client.execute('UPDATE channels SET org_id = NULL')).rejects.toThrow(/channels_org_requires_owner/);
			}
			expect(await rowsIn(client, 'channels')).toEqual(settled);
			closeMigratedDbs();
		})
	);
});

test('a run stopped by a channel that breaks the contract loses nothing, and works once the channel is fixed', async () => {
	await fc.assert(
		fc.asyncProperty(any.filter((stored) => stored.some((channel) => channel.user_id !== null && channel.org_id === null)), async (stored) => {
			const client = await databaseBefore(MIGRATION, { channels: stored });
			await expect(runMigration(client, MIGRATION)).rejects.toThrow(/channels_org_requires_owner/);
			await client.execute("UPDATE channels SET org_id = 'given' WHERE user_id IS NOT NULL AND org_id IS NULL");
			const fixed = await rowsIn(client, 'channels');
			expect(fixed).toHaveLength(stored.length);
			await runMigration(client, MIGRATION);
			expect(await rowsIn(client, 'channels')).toEqual(fixed);
			await expectTenancyContract(client);
			closeMigratedDbs();
		})
	);
});
