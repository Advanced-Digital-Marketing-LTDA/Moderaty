import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import fc from 'fast-check';
import { expect, onTestFinished, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, expectServedBy, insertRow, rowsIn, rowsOf, textArb } from './migrationTestUtils';

const MIGRATION = '0057_review_refund_observations.sql';
const recoveries = await rowsOf(MIGRATION, 'stripe_auto_topup_recoveries');

test('restores the exact dev-applied refund migration and its original ordering', () => {
	const journal = JSON.parse(readFileSync(new URL('../../../../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
	const entry = journal.entries.find((row: { tag: string }) => row.tag === '0057_review_refund_observations');
	expect(entry).toMatchObject({ idx: 57, when: 1790801496704 });
	const sql = readFileSync(new URL('../../../../drizzle/0057_review_refund_observations.sql', import.meta.url));
	expect(createHash('sha256').update(sql).digest('hex')).toBe('25563e3211b472f5c131c7c8d4be79baf301d22a86b24ed92ab72b8828d64611');
});

test('refunds owed keep their place in the search, and each charge has one observed refund, its team known or not', async () => {
	onTestFinished(closeMigratedDbs);
	await fc.assert(
		fc.asyncProperty(recoveries, textArb, fc.nat(), fc.option(textArb), async (stored, charge, cents, team) => {
			const { client, created } = await expectOnlyAdds(MIGRATION, { stripe_auto_topup_recoveries: stored }, { stripe_auto_topup_recoveries: { lookup_cursor: null, lookup_candidate_id: null } });
			expect(created).toEqual(['stripe_refund_observations']);
			const seen = { charge_id: charge, refunded_amount_cents: cents, occurred_at: 'today', org_id: team };
			await insertRow(client, 'stripe_refund_observations', seen);
			expect(await rowsIn(client, 'stripe_refund_observations')).toEqual([seen]);
			await expect(insertRow(client, 'stripe_refund_observations', { ...seen, refunded_amount_cents: cents + 1 })).rejects.toThrow(/UNIQUE/);
			await expectServedBy(client, 'stripe_auto_topup_recoveries', 'stripe_auto_topup_recoveries_customer_idx', 'customer_id=? AND resolved_at=?');
			closeMigratedDbs();
		})
	);
});
