import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, databaseBefore, expectOnlyAdds, expectServedBy, insertRow, rowsIn, rowsOf, runMigration, textArb } from './migrationTestUtils';

const MIGRATION = '0062_hosted_welcome_email.sql';
const users = await rowsOf(MIGRATION, 'users');
const STATES = ['never_sent', 'historical_unknown', 'queued', 'claimed', 'in_flight', 'accepted', 'retryable_failure', 'permanent_failure', 'suppressed', 'ambiguous'];
const welcome = { campaign: 'welcome', template_version: 1, source: 'signup', message_id: '<id@example.com>' };

afterEach(closeMigratedDbs);

test('nobody who signed up earlier is queued for a welcome', async () => {
	await fc.assert(
		fc.asyncProperty(users, async (stored) => {
			const { client, created } = await expectOnlyAdds(MIGRATION, { users: stored }, {});
			expect(created).toEqual(['welcome_emails']);
			expect(await rowsIn(client, 'welcome_emails')).toEqual([]);
			closeMigratedDbs();
		})
	);
});

test('an account has one welcome per campaign, in a known state, gone with the account', async () => {
	await fc.assert(
		fc.asyncProperty(users.filter((stored) => stored.length > 0), fc.constantFrom(...STATES), textArb.filter((text) => !STATES.includes(text)), async (stored, state, unknown) => {
			const client = await databaseBefore(MIGRATION, { users: stored });
			await runMigration(client, MIGRATION);
			const [{ id }] = stored;
			await expect(insertRow(client, 'welcome_emails', { ...welcome, user_id: id, state: unknown })).rejects.toThrow(/welcome_emails_state/);
			await expect(insertRow(client, 'welcome_emails', { ...welcome, user_id: 'nobody has this id, it is too long', state })).rejects.toThrow(/FOREIGN KEY/);
			await insertRow(client, 'welcome_emails', { ...welcome, user_id: id, state });
			expect(await rowsIn(client, 'welcome_emails')).toEqual([expect.objectContaining({ state, attempts: 0, queued_at: null, accepted_at: null, last_error: null, suppression_reason: null })]);
			await expect(insertRow(client, 'welcome_emails', { ...welcome, user_id: id, state })).rejects.toThrow(/UNIQUE/);
			await insertRow(client, 'welcome_emails', { ...welcome, campaign: 'another', user_id: id, state });
			await expectServedBy(client, 'welcome_emails', 'welcome_emails_due_idx', 'state=? AND next_retry_at<?');
			await expectServedBy(client, 'welcome_emails', 'welcome_emails_lease_idx', 'state=? AND lease_expires_at<?');
			await client.execute('DELETE FROM users');
			expect(await rowsIn(client, 'welcome_emails')).toEqual([]);
			closeMigratedDbs();
		})
	);
});
