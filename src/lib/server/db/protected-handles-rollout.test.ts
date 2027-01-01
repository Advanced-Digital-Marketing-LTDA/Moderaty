import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, rowsOf } from './migrationTestUtils';

const MIGRATION = '0073_protected_handles_rollout_compatibility.sql';
const handles = await rowsOf(MIGRATION, 'channel_allowed_handles');

afterEach(closeMigratedDbs);

// The build migrates before the old version stops, and the old version still reads this column by name.
test('the version still running can read every protected handle, and finds no account behind any', async () => {
	await fc.assert(
		fc.asyncProperty(handles, async (stored) => {
			await expectOnlyAdds(MIGRATION, { channel_allowed_handles: stored }, { channel_allowed_handles: { resolved_channel_id: null } });
			closeMigratedDbs();
		})
	);
});
