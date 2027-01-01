import fc from 'fast-check';
import { afterEach, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, expectServedBy, rowsOf } from './migrationTestUtils';

const MIGRATION = '0061_contact_message_delivery.sql';
const rows = await rowsOf(MIGRATION, 'contact_submissions');

afterEach(closeMigratedDbs);

test('no earlier contact request is queued for a notification, and the due ones are found by date', async () => {
	await fc.assert(
		fc.asyncProperty(rows, async (stored) => {
			const { client } = await expectOnlyAdds(MIGRATION, { contact_submissions: stored }, { contact_submissions: { message: null, notification_due_at: null, notification_claim: null, notification_sent_at: null } });
			await expectServedBy(client, 'contact_submissions', 'contact_submissions_notification_due_idx', 'notification_due_at<?');
			closeMigratedDbs();
		})
	);
});
