import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, expectOnlyAdds, rowsIn, rowsOf, type Values } from './migrationTestUtils';

import { isoTimestampArb } from '$lib/server/testarbitraries';

const MIGRATION = '0063_welcome_campaign_pacing.sql';
const ACTIVE = ['claimed', 'in_flight'];
const OUTAGES = ['configuration', 'authentication', 'tls', 'dns'];
const START = '1970-01-01T00:00:00.000Z';
const maybeIso = fc.option(isoTimestampArb);
const users = (await rowsOf(MIGRATION, 'users')).filter((stored) => stored.length > 0);
const anyMails = await rowsOf(MIGRATION, 'welcome_emails', {
	state: fc.constantFrom(...ACTIVE, 'queued', 'accepted', 'retryable_failure'),
	last_error: fc.option(fc.constantFrom(...OUTAGES, 'recipient')),
	last_attempt_at: maybeIso,
	lease_expires_at: maybeIso,
	next_retry_at: maybeIso,
	accepted_at: fc.option(isoTimestampArb, { freq: 3 }),
	suppression_reason: fc.option(fc.constant('deleted'), { freq: 3 })
});
/** Mails that only an outage holds back, so that each kind of outage decides the wait on its own. */
const heldMails = await rowsOf(MIGRATION, 'welcome_emails', {
	state: fc.constant('queued'),
	last_error: fc.constantFrom(...OUTAGES),
	last_attempt_at: fc.constant(null),
	next_retry_at: isoTimestampArb,
	accepted_at: fc.constant(null),
	suppression_reason: fc.constant(null)
});
const welcomes = fc.oneof(anyMails, heldMails);

afterEach(closeMigratedDbs);

test('each campaign waits exactly as long as its last mail, a mail on its way or an outage demands, and keeps that after its accounts go', async () => {
	await fc.assert(
		fc.asyncProperty(users, welcomes, async (accounts, stored) => {
			const mails = accounts.flatMap((account, i): Values[] =>
				['a', 'b'].flatMap((campaign, j) => (stored[i * 2 + j] ? [{ ...stored[i * 2 + j], user_id: account.id, campaign }] : []))
			);
			const { client, created } = await expectOnlyAdds(MIGRATION, { users: accounts, welcome_emails: mails }, {});
			expect(created).toEqual(['welcome_campaigns']);

			const demands = new Map<unknown, string[]>();
			for (const mail of mails) {
				const waits = demands.get(mail.campaign) ?? [START];
				if (mail.last_attempt_at) waits.push(new Date(Date.parse(String(mail.last_attempt_at)) + 60_000).toISOString());
				if (ACTIVE.includes(String(mail.state)) && mail.lease_expires_at) waits.push(String(mail.lease_expires_at));
				const unsent = mail.accepted_at === null && mail.suppression_reason === null;
				if (mail.state === 'queued' && OUTAGES.includes(String(mail.last_error)) && unsent && mail.next_retry_at) waits.push(String(mail.next_retry_at));
				demands.set(mail.campaign, waits);
			}
			const pacing = await rowsIn(client, 'welcome_campaigns');
			expect(pacing).toHaveLength(demands.size);
			expect(pacing).toEqual(expect.arrayContaining([...demands].map(([campaign, waits]) => ({ campaign, next_attempt_at: waits.sort().at(-1) }))));

			await client.execute('DELETE FROM users');
			expect(await rowsIn(client, 'welcome_emails')).toEqual([]);
			expect(await rowsIn(client, 'welcome_campaigns')).toEqual(pacing);
			closeMigratedDbs();
		})
	);
});
