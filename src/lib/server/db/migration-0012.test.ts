import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, expectServedBy, insertRow, migrated, migrationStatements, rowsIn, rowsOf, textArb } from './migrationTestUtils';

const MIGRATION = '0012_organizations.sql';
const users = await rowsOf(MIGRATION, 'users', { google_sub: fc.oneof(textArb, textArb.map((id) => `deleted:${id}`)) });
const channels = await rowsOf(MIGRATION, 'channels');
const backfill = migrationStatements(MIGRATION).slice(-3);
// Channels of an account, of nobody, and of an account that no longer exists.
const seedArb = fc.tuple(users, channels, fc.array(fc.nat({ max: 6 }), { minLength: 5, maxLength: 5 })).map(([accounts, stored, owners]) => ({
	users: accounts,
	channels: stored.map((channel, i) => ({ ...channel, user_id: accounts[owners[i]]?.id ?? (owners[i] === 6 ? 'gone' : null) }))
}));

afterEach(closeMigratedDbs);

test('each living account gets one team of its own, which takes its channels, and nobody else gets one', async () => {
	await fc.assert(
		fc.asyncProperty(seedArb, async (seed) => {
			const client = await migrated(MIGRATION, seed);
			const living = seed.users.filter((user) => !String(user.google_sub).startsWith('deleted:'));
			const teams = await rowsIn(client, 'organizations');
			expect(teams).toHaveLength(living.length);
			expect(teams).toEqual(expect.arrayContaining(living.map((user) => expect.objectContaining({ personal_for: user.id, name: user.display_name, plan: user.plan }))));

			const teamOf = new Map(teams.map((team) => [team.personal_for, team.id]));
			const members = await rowsIn(client, 'memberships');
			expect(members).toHaveLength(living.length);
			expect(members).toEqual(expect.arrayContaining(living.map((user) => expect.objectContaining({ user_id: user.id, org_id: teamOf.get(user.id as string), role: 'owner' }))));

			const kept = await rowsIn(client, 'channels');
			expect(kept).toHaveLength(seed.channels.length);
			expect(kept).toEqual(expect.arrayContaining(seed.channels.map((channel) => ({ ...channel, org_id: teamOf.get(channel.user_id as string) ?? null }))));
			closeMigratedDbs();
		})
	);
});

test('filling in again changes nothing, and gives back a lost ownership even to someone who joined another team', async () => {
	await fc.assert(
		fc.asyncProperty(seedArb, fc.boolean(), async (seed, joined) => {
			const client = await migrated(MIGRATION, seed);
			if (joined) await insertRow(client, 'organizations', { id: 'shared', name: 'Shared' });
			const read = async () => [await rowsIn(client, 'organizations'), (await rowsIn(client, 'memberships')).map(({ created_at: _when, ...membership }) => membership), await rowsIn(client, 'channels')];
			const teams = (await rowsIn(client, 'organizations')).filter((team) => team.personal_for !== null);
			if (joined) for (const team of teams) await insertRow(client, 'memberships', { user_id: team.personal_for, org_id: 'shared', role: 'member' });
			if (joined) await client.execute("UPDATE channels SET org_id = 'shared' WHERE rowid % 2 = 0");
			const settled = await read();
			for (const statement of backfill) await client.execute(statement);
			expect(await read()).toEqual(settled);

			await client.execute("DELETE FROM memberships WHERE role = 'owner'");
			for (const statement of backfill) await client.execute(statement);
			const sorted = (state: object[][]) => state.map((rows) => rows.map((row) => JSON.stringify(row)).sort());
			expect(sorted(await read())).toEqual(sorted(settled));
			closeMigratedDbs();
		})
	);
});

test('a team\'s channels are found without reading every team\'s', async () => {
	await fc.assert(
		fc.asyncProperty(seedArb, async (seed) => {
			await expectServedBy(await migrated(MIGRATION, seed), 'channels', 'channels_org_id_idx', 'org_id=?');
			closeMigratedDbs();
		})
	);
});
