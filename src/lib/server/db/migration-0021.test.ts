import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, rowsOf } from './migrationTestUtils';

const MIGRATION = '0021_gifted_bullseye.sql';
const rows = await rowsOf(MIGRATION, 'moderation_actions');

afterEach(closeMigratedDbs);

test('actions already staged or done are kept as they were and name nobody', async () => {
	await fc.assert(
		fc.asyncProperty(rows, async (stored) => {
			await expectOnlyAdds(MIGRATION, { moderation_actions: stored }, { moderation_actions: { author_handle: null } });
			closeMigratedDbs();
		})
	);
});
