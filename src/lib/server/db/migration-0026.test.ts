import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { applyMigration, closeMigratedDbs, expectServedBy, insertRow, rowsIn, schemaBefore, textArb } from './migrationTestUtils';

const MIGRATION = '0026_contact_form_opt_in.sql';
const requestArb = fc.record({ email: textArb, name: textArb, verification_token: textArb, expires_at: textArb, consent_text: textArb, ip: textArb, user_agent: textArb });

afterEach(closeMigratedDbs);

test('a request starts unconfirmed with all its evidence, and no two share a link', async () => {
	const schema = await schemaBefore(MIGRATION);
	await fc.assert(
		fc.asyncProperty(requestArb, requestArb, fc.constantFrom(...(['email', 'name', 'verification_token', 'expires_at', 'consent_text', 'ip', 'user_agent'] as const)), async (request, other, required) => {
			const client = await applyMigration(schema, MIGRATION);
			await insertRow(client, 'contact_submissions', request);
			const [stored] = await rowsIn(client, 'contact_submissions');
			expect(stored).toMatchObject({ ...request, status: 'pending', verified_at: null });
			expect(Date.parse(String(stored.created_at))).toBeGreaterThan(Date.now() - 60_000);

			await expect(insertRow(client, 'contact_submissions', { ...other, verification_token: request.verification_token })).rejects.toThrow(/UNIQUE/);
			await expect(insertRow(client, 'contact_submissions', { ...other, [required]: null })).rejects.toThrow(/NOT NULL/);
			await insertRow(client, 'contact_submissions', { ...other, verification_token: `${request.verification_token}+` });
			await expectServedBy(client, 'contact_submissions', 'contact_submissions_status_email_idx', 'status=? AND email=?');
			closeMigratedDbs();
		})
	);
});
