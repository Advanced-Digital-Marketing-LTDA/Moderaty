import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, expectServedBy, linked, migrated, rowsIn, rowsOf, textArb } from './migrationTestUtils';

const MIGRATION = '0011_consents_email.sql';
// '[deleted]' is what an account deleted before this migration has for an address.
const users = await rowsOf(MIGRATION, 'users', { email: fc.oneof(textArb, fc.constant('[deleted]')) });
const consents = await rowsOf(MIGRATION, 'consents');

afterEach(closeMigratedDbs);

test('each consent takes its owner\'s address unless the account was deleted, and only the deletion date leaves the accounts', async () => {
	await fc.assert(
		fc.asyncProperty(users, consents, async (accounts, given) => {
			const evidence = linked(given, 'user_id', accounts);
			const client = await migrated(MIGRATION, { users: accounts, consents: evidence });

			const address = new Map(accounts.map((account) => [account.id, account.email === '[deleted]' ? null : account.email]));
			const kept = await rowsIn(client, 'consents');
			expect(kept).toHaveLength(evidence.length);
			expect(kept).toEqual(expect.arrayContaining(evidence.map((consent) => ({ ...consent, email: address.get(consent.user_id) }))));

			const remaining = await rowsIn(client, 'users');
			expect(remaining).toHaveLength(accounts.length);
			expect(remaining).toEqual(expect.arrayContaining(accounts.map(({ deleted_at: _gone, ...account }) => account)));
			closeMigratedDbs();
		})
	);
});

test('the retention sweep finds old evidence without reading the whole log', async () => {
	await fc.assert(
		fc.asyncProperty(users, consents, async (accounts, given) => {
			const client = await migrated(MIGRATION, { users: accounts, consents: linked(given, 'user_id', accounts) });
			await expectServedBy(client, 'consents', 'consents_email_retention_idx', 'created_at<?', 'email IS NOT NULL AND created_at<?');
			closeMigratedDbs();
		})
	);
});
