import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, rowsOf } from './migrationTestUtils';

const MIGRATION = '0050_feedback_clustering_recovery.sql';
const rows = await rowsOf(MIGRATION, 'feedback_digests');

afterEach(closeMigratedDbs);

test('past digests say nothing about how well they were grouped, and are otherwise unchanged', async () => {
	await fc.assert(
		fc.asyncProperty(rows, async (stored) => {
			await expectOnlyAdds(MIGRATION, { feedback_digests: stored }, { feedback_digests: { clustering_degraded: null } });
			closeMigratedDbs();
		})
	);
});
