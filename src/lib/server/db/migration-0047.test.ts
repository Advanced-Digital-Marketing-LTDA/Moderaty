import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, expectServedBy, rowsOf } from './migrationTestUtils';

const MIGRATION = '0047_zero_credit_retention.sql';
const rows = await rowsOf(MIGRATION, 'users');

afterEach(closeMigratedDbs);

test('no account is already counting down when the countdown arrives, and the sweep finds the next ones by when it last looked', async () => {
	await fc.assert(
		fc.asyncProperty(rows, async (stored) => {
			const { client } = await expectOnlyAdds(MIGRATION, { users: stored }, { users: { zero_credits_since: null, zero_credits_notified_at: null, zero_credits_checked_at: null } });
			await expectServedBy(client, 'users', 'users_zero_credits_checked_idx', 'zero_credits_checked_at<?');
			closeMigratedDbs();
		})
	);
});
