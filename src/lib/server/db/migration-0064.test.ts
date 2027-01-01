import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { channelsOf, closeMigratedDbs, expectOnlyAdds, insertRow, rowsIn, textArb } from './migrationTestUtils';

const MIGRATION = '0064_cron_workload_fairness.sql';
const channels = await channelsOf(MIGRATION);
const KINDS = ['preview', 'live'];

afterEach(closeMigratedDbs);

test('there is one turn to take, previews first, always a known kind of work, and no channel changes', async () => {
	await fc.assert(
		fc.asyncProperty(channels, fc.integer().filter((id) => id !== 1), fc.constantFrom(...KINDS), textArb.filter((text) => !KINDS.includes(text)), async (stored, id, kind, unknown) => {
			const { client, created } = await expectOnlyAdds(MIGRATION, { channels: stored }, {});
			expect(created).toEqual(['cron_workload_state']);
			await insertRow(client, 'cron_workload_state', { id: 1 });
			expect(await rowsIn(client, 'cron_workload_state')).toEqual([{ id: 1, next_workload: 'preview' }]);
			await expect(insertRow(client, 'cron_workload_state', { id, next_workload: kind })).rejects.toThrow(/cron_workload_singleton/);
			await expect(client.execute({ sql: 'UPDATE cron_workload_state SET next_workload = ?', args: [unknown] })).rejects.toThrow(/cron_workload_kind/);
			await client.execute({ sql: 'UPDATE cron_workload_state SET next_workload = ?', args: [kind] });
			expect(await rowsIn(client, 'cron_workload_state')).toEqual([{ id: 1, next_workload: kind }]);
			closeMigratedDbs();
		})
	);
});
