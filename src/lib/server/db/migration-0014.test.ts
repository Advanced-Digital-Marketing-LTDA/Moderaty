import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { channelsOf, closeMigratedDbs, expectOnlyAdds, expectTenancyContract } from './migrationTestUtils';

const MIGRATION = '0014_channels_history_state.sql';
const channels = await channelsOf(MIGRATION);

afterEach(closeMigratedDbs);

test('only a history scan that knows both where it is and where it ends is carried over', async () => {
	await fc.assert(
		fc.asyncProperty(channels, async (stored) => {
			const { client } = await expectOnlyAdds(MIGRATION, { channels: stored }, {
				channels: ({ next_page_token: page = null, scan_cursor: end = null }) =>
					page !== null && end !== null ? { history_next_page_token: page, history_boundary: end } : { history_next_page_token: null, history_boundary: null }
			});
			await expectTenancyContract(client);
			closeMigratedDbs();
		})
	);
});
