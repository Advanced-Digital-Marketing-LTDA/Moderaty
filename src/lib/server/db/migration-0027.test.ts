import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, expectServedBy, insertRow, migrated, rowsIn, rowsOf, textArb } from './migrationTestUtils';

const MIGRATION = '0027_stripe_receipt_and_reversal_keys.sql';
const reversals = await rowsOf(MIGRATION, 'stripe_pending_reversals');
const events = await rowsOf(MIGRATION, 'stripe_events');

afterEach(closeMigratedDbs);

test('a charge can wait once for each reason, and every delivery about one object is taken once', async () => {
	await fc.assert(
		fc.asyncProperty(reversals, events, textArb, async (waiting, received, suffix) => {
			const client = await migrated(MIGRATION, { stripe_pending_reversals: waiting, stripe_events: received });
			for (const [table, stored] of [['stripe_pending_reversals', waiting], ['stripe_events', received]] as const) {
				const kept = await rowsIn(client, table);
				expect(kept).toHaveLength(stored.length);
				expect(kept).toEqual(expect.arrayContaining(stored));
			}
			for (const { charge_id, reason } of waiting) {
				await expect(insertRow(client, 'stripe_pending_reversals', { charge_id, reason })).rejects.toThrow(/UNIQUE/);
				// Longer than every stored value, so it is one none of them is.
				await insertRow(client, 'stripe_pending_reversals', { charge_id, reason: `${waiting.map((row) => row.reason).join('|')}|${String(reason)}${suffix}` });
			}
			for (const { event_id, event_type, object_id, object_type } of received) {
				const about = { event_type, object_id, object_type };
				await expect(insertRow(client, 'stripe_events', { ...about, event_id })).rejects.toThrow(/UNIQUE/);
				await insertRow(client, 'stripe_events', { ...about, event_id: `${received.map((row) => row.event_id).join('|')}|${String(event_id)}` });
			}
			await expectServedBy(client, 'stripe_events', 'stripe_events_type_object_idx', 'event_type=? AND object_id=?');
			closeMigratedDbs();
		})
	);
});
