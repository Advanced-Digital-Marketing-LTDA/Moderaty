import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, databaseBefore, expectOnlyAdds, expectServedBy, expectSound, insertRow, linked, rowsIn, rowsOf, runMigration, type Values } from './migrationTestUtils';

const REBUILD = '0053_refund_recovery_review.sql';
const BACKFILL = '0054_backfill_refund_recovery_customers.sql';
const CURSOR = '0056_auto_topup_recovery_cursor.sql';
const organizations = await rowsOf(REBUILD, 'organizations');
const recoveries = await rowsOf(REBUILD, 'stripe_auto_topup_recoveries');
const reversals = await rowsOf(REBUILD, 'stripe_pending_reversals');
const laterOrganizations = await rowsOf(BACKFILL, 'organizations');
const laterRecoveries = await rowsOf(BACKFILL, 'stripe_auto_topup_recoveries');
const cursorRecoveries = await rowsOf(CURSOR, 'stripe_auto_topup_recoveries');
// A team has one refund per attempt.
const perAttempt = (owed: Values[], teams: Values[]) => linked(owed.map((refund, i) => ({ ...refund, attempt_at: `attempt ${i}` })), 'org_id', teams);

afterEach(closeMigratedDbs);

test('every refund still owed survives the rebuild, one per attempt, and outlives its team', async () => {
	await fc.assert(
		fc.asyncProperty(organizations, recoveries, reversals, async (teams, owed, waiting) => {
			const seed = { organizations: teams, stripe_auto_topup_recoveries: perAttempt(owed, teams), stripe_pending_reversals: waiting };
			const { client } = await expectOnlyAdds(REBUILD, seed, {
				stripe_auto_topup_recoveries: { customer_id: null },
				organizations: { auto_topup_attempt_at: null, auto_topup_submitted_at: null },
				stripe_pending_reversals: { occurred_at: null },
				mercado_pago_checkout_attempts: { refunded_amount_cents: null }
			}, ['stripe_auto_topup_recoveries']);
			const kept = await rowsIn(client, 'stripe_auto_topup_recoveries');
			for (const { org_id, attempt_at } of kept) {
				await expect(insertRow(client, 'stripe_auto_topup_recoveries', { org_id, attempt_at })).rejects.toThrow(/UNIQUE/);
			}
			await expectServedBy(client, 'stripe_auto_topup_recoveries', 'stripe_auto_topup_recoveries_payment_idx', 'org_id=? AND payment_intent_id=?');
			await client.execute('DELETE FROM organizations');
			expect(await rowsIn(client, 'stripe_auto_topup_recoveries')).toEqual(kept);
			await expectSound(client);
			closeMigratedDbs();
		})
	);
});

test('a refund without a customer takes its team\'s, and keeps it whatever the team\'s becomes', async () => {
	await fc.assert(
		fc.asyncProperty(laterOrganizations, laterRecoveries, async (teams, stored) => {
			const owed = perAttempt(stored, teams);
			const customer = new Map(teams.map((team) => [team.id, team.stripe_customer_id]));
			const client = await databaseBefore(BACKFILL, { organizations: teams, stripe_auto_topup_recoveries: owed });
			await runMigration(client, BACKFILL);
			const filled = await rowsIn(client, 'stripe_auto_topup_recoveries');
			expect(filled).toHaveLength(owed.length);
			expect(filled).toEqual(expect.arrayContaining(owed.map((refund) => ({ ...refund, customer_id: refund.customer_id ?? customer.get(refund.org_id) }))));

			await client.execute("UPDATE organizations SET stripe_customer_id = 'changed ' || id");
			await runMigration(client, BACKFILL);
			const known = (rows: typeof filled) => rows.filter((refund) => filled.some((earlier) => earlier.id === refund.id && earlier.customer_id !== null));
			expect(known(await rowsIn(client, 'stripe_auto_topup_recoveries'))).toEqual(known(filled));
			closeMigratedDbs();
		})
	);
});

test('a refund being looked for starts from the first page', async () => {
	await fc.assert(
		fc.asyncProperty(cursorRecoveries, async (stored) => {
			await expectOnlyAdds(CURSOR, { stripe_auto_topup_recoveries: stored }, { stripe_auto_topup_recoveries: { payment_lookup_cursor: null } });
			closeMigratedDbs();
		})
	);
});
