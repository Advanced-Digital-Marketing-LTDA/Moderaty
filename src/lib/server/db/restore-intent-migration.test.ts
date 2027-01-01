import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, rowsOf } from './migrationTestUtils';

const MIGRATION = '0065_restore_intent_binding.sql';
const comments = await rowsOf(MIGRATION, 'comments', { status: fc.constantFrom('restoring', 'approved', 'rejected') });
const audit = await rowsOf(MIGRATION, 'audit_log');

afterEach(closeMigratedDbs);

test('a comment already being restored is tied to no request, and its history stays', async () => {
	await fc.assert(
		fc.asyncProperty(comments, audit, async (stored, log) => {
			await expectOnlyAdds(MIGRATION, { comments: stored, audit_log: log }, { comments: { restore_intent_id: null } });
			closeMigratedDbs();
		})
	);
});
