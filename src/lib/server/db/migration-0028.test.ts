import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, insertRow, migrated, rowsIn, rowsOf } from './migrationTestUtils';

const MIGRATION = '0028_contact_submissions_pending_email_unique.sql';
const requests = await rowsOf(MIGRATION, 'contact_submissions', {
	email: fc.constantFrom('ann@example.com', 'ben@example.com'),
	status: fc.constantFrom('pending', 'verified')
});

afterEach(closeMigratedDbs);

test('only the newest open request of each address stays, confirmed ones all stay, and a second open one is refused', async () => {
	await fc.assert(
		fc.asyncProperty(requests, async (stored) => {
			const client = await migrated(MIGRATION, { contact_submissions: stored });
			const replaced = (request: (typeof stored)[number]) =>
				request.status === 'pending' && stored.some((other) => other.status === 'pending' && other.email === request.email && Number(other.id) > Number(request.id));
			const expected = stored.filter((request) => !replaced(request));
			const kept = await rowsIn(client, 'contact_submissions');
			expect(kept).toHaveLength(expected.length);
			expect(kept).toEqual(expect.arrayContaining(expected));

			for (const [i, request] of expected.entries()) {
				const again = { ...request, id: null, verification_token: `again ${i}` };
				if (request.status === 'pending') await expect(insertRow(client, 'contact_submissions', again)).rejects.toThrow(/UNIQUE/);
				else await insertRow(client, 'contact_submissions', again);
			}
			closeMigratedDbs();
		})
	);
});
