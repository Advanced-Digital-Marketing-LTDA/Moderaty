import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { channelsOf, closeMigratedDbs, expectOnlyAdds, expectTenancyContract } from './migrationTestUtils';

const MIGRATION = '0015_channels_protect_flags.sql';
const channels = await channelsOf(MIGRATION);

afterEach(closeMigratedDbs);

test('both protections start off on every channel, a channel always has a setting, and nothing else changes', async () => {
	await fc.assert(
		fc.asyncProperty(channels, fc.constantFrom('protect_lgbtqia', 'protect_women'), async (stored, protection) => {
			const { client } = await expectOnlyAdds(MIGRATION, { channels: stored }, { channels: { protect_lgbtqia: 0, protect_women: 0 } });
			await expectTenancyContract(client);
			await client.execute("INSERT INTO channels (id, title, refresh_token_enc) VALUES ('later', 'Later', 'token')");
			await expect(client.execute(`UPDATE channels SET ${protection} = NULL`)).rejects.toThrow(/NOT NULL/);
			closeMigratedDbs();
		})
	);
});
