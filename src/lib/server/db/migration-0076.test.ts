import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { applyMigration, closeMigratedDbs, insertRow, rowsIn, schemaBefore, textArb } from './migrationTestUtils';

const MIGRATION = '0076_youtube_quota_usage.sql';

afterEach(closeMigratedDbs);

test('each day has one meter, which starts at zero with quota left', async () => {
	const schema = await schemaBefore(MIGRATION);
	await fc.assert(
		fc.asyncProperty(textArb, fc.nat(), async (day, units) => {
			const client = await applyMigration(schema, MIGRATION);
			await insertRow(client, 'youtube_quota_usage', { day });
			expect(await rowsIn(client, 'youtube_quota_usage')).toEqual([{ day, units: 0, exhausted_at: null }]);
			await expect(insertRow(client, 'youtube_quota_usage', { day, units })).rejects.toThrow(/UNIQUE/);
			await expect(insertRow(client, 'youtube_quota_usage', { day: null, units })).rejects.toThrow(/NOT NULL/);
			await expect(insertRow(client, 'youtube_quota_usage', { day: `${day}+`, units: null })).rejects.toThrow(/NOT NULL/);
			await insertRow(client, 'youtube_quota_usage', { day: `${day}+`, units });
			closeMigratedDbs();
		})
	);
});
