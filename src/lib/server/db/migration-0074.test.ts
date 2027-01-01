import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, rowsOf } from './migrationTestUtils';

const MIGRATION = '0074_free_dry_run_used_at.sql';
const rows = await rowsOf(MIGRATION, 'organizations');

afterEach(closeMigratedDbs);

test('every team still has its free dry run, and nothing else about it changes', async () => {
	await fc.assert(
		fc.asyncProperty(rows, async (stored) => {
			await expectOnlyAdds(MIGRATION, { organizations: stored }, { organizations: { free_dry_run_used_at: null } });
			closeMigratedDbs();
		})
	);
});
