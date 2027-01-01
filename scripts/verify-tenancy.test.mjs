// The probe passes a database whose tenancy rules hold, and names exactly the
// rules that a broken one violates.
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { idArb } from '../src/lib/server/testarbitraries';
import { runScript, temporaryDatabases, withDatabase } from './test-fixtures/run-script.mjs';
import { everyRow, migratedDatabases, store } from './test-fixtures/migrated-database.mjs';

const migrated = migratedDatabases('verify-tenancy');
const empty = temporaryDatabases('verify-tenancy-other');
const CONTRACT = /CONSTRAINT "channels_org_requires_owner" CHECK\s*\(.*\)/;
const LATER = '2099-01-01T00:00:00.000Z';

const user = (id) => ({ id, google_sub: `sub-${id}`, email: `${id}@example.com`, display_name: id });
const channel = (id, org_id, user_id = null) => ({ id, org_id, user_id, title: 'Channel', refresh_token_enc: 'enc' });
const ROWS_OF_A_CHANNEL = {
	comments: (id, channel_id) => ({ id, channel_id, text: 'hi', published_at: LATER, status: 'approved', decided_by: 'ai' }),
	moderation_actions: (id, channel_id) => ({ comment_id: id, channel_id, action: 'hold', reason: 'r', state: 'completed' }),
	audit_log: (id, channel_id) => ({ comment_id: id, channel_id, action: 'approve', reason: 'r', actor: 'user' }),
	rules: (id, channel_id) => ({ channel_id, type: 'keyword', pattern: id, action: 'hold' }),
	channel_allowed_handles: (id, channel_id) => ({ channel_id, handle: `@${id}` })
};

/** People with their own team, shared teams, and everything a channel collects; all rules hold. */
const healthyArb = fc.record({
	people: fc.uniqueArray(idArb, { minLength: 1, maxLength: 3 }),
	shared: fc.uniqueArray(idArb, { maxLength: 2 }),
	deleted: fc.uniqueArray(idArb, { maxLength: 2 }),
	orphan: fc.boolean()
}).map(({ people, shared, deleted, orphan }) => {
	const teams = shared.map((id) => `shared-${id}`);
	const channels = [
		...people.map((id) => channel(`UC-${id}`, `own-${id}`, id)),
		...teams.map((id) => channel(`UC-${id}`, id)),
		// A channel from before accounts, with the id an old probe used.
		...(orphan ? [channel('UCverify-probe', null)] : [])
	];
	return {
		users: [...people.map(user), ...deleted.map((id) => ({ ...user(`gone-${id}`), google_sub: `deleted:${id}` }))],
		organizations: [...people.map((id) => ({ id: `own-${id}`, name: 'Own', personal_for: id })), ...teams.map((id) => ({ id, name: 'Shared' }))],
		memberships: [
			...people.map((id) => ({ user_id: id, org_id: `own-${id}`, role: 'owner' })),
			...teams.flatMap((id) => people.map((person, i) => ({ user_id: person, org_id: id, role: i === 0 ? 'owner' : 'member' })))
		],
		channels,
		sessions: people.flatMap((id) => [null, `own-${id}`, ...teams].map((org, i) => ({ id: `s-${id}-${i}`, user_id: id, active_org_id: org, expires_at: LATER }))),
		...Object.fromEntries(Object.entries(ROWS_OF_A_CHANNEL).map(([table, row]) => [table, channels.map(({ id }) => row(`row-${id}`, id))]))
	};
});

const EXACTLY_ONE = 'every live user has exactly one personal org';
const OWNS = 'every live user owns their personal org';
const OWNERLESS = 'no ownerless orgs';
const MEMBERLESS = 'no memberless orgs';
const CONTRACT_DDL = 'channels DDL contains channels_org_requires_owner';
const CONTRACT_BITES = 'owned channel with NULL org is rejected';

/** Each way to break a rule, with the rules it breaks. */
const VIOLATIONS = [
	{ breaks: [EXACTLY_ONE, OWNS], rows: () => ({ users: [user('bad')] }) },
	{ breaks: [OWNS, OWNERLESS], rows: () => ({ users: [user('bad')], organizations: [{ id: 'bad-org', name: 'n', personal_for: 'bad' }], memberships: [{ user_id: 'bad', org_id: 'bad-org', role: 'admin' }] }) },
	{ breaks: [OWNERLESS], rows: (person) => ({ organizations: [{ id: 'bad', name: 'n' }], memberships: [{ user_id: person, org_id: 'bad', role: 'member' }] }) },
	{ breaks: [OWNERLESS, MEMBERLESS], rows: () => ({ organizations: [{ id: 'bad', name: 'n' }] }) },
	{ breaks: [OWNERLESS, MEMBERLESS, 'zero channels in orgs with no memberships'], rows: () => ({ organizations: [{ id: 'bad', name: 'n' }], channels: [channel('UC-bad', 'bad')] }) },
	{
		breaks: ['zero sessions acting in an org the user is not a member of'],
		rows: (person) => ({
			users: [user('other')], organizations: [{ id: 'other-org', name: 'n', personal_for: 'other' }], memberships: [{ user_id: 'other', org_id: 'other-org', role: 'owner' }],
			sessions: [{ id: 'bad', user_id: person, active_org_id: 'other-org', expires_at: LATER }]
		})
	},
	{ breaks: ['PRAGMA foreign_key_check returns zero rows'], rows: (person) => ({ memberships: [{ user_id: person, org_id: 'bad', role: 'owner' }] }), names: 'memberships' },
	...Object.entries(ROWS_OF_A_CHANNEL).map(([table, row]) => ({ breaks: [`zero ${table} with channel_id missing from channels`], rows: () => ({ [table]: [row('x', 'UC-bad')] }) }))
];

async function probe(url) {
	const run = await runScript('verify-tenancy', { env: { TURSO_DATABASE_URL: url } });
	const checks = [...run.stdout.matchAll(/^(PASS|FAIL) {2}(.*?)(?: — (.*))?$/gm)].map(([, verdict, label, detail]) => ({ verdict, label, detail }));
	return { ...run, labels: checks.map(({ label }) => label), failed: checks.filter(({ verdict }) => verdict === 'FAIL') };
}

/** Fails unless the probe named exactly these broken rules and left every row alone. */
async function expectFailures(url, breaks) {
	const before = await everyRow(url);
	const run = await probe(url);
	expect(run.failed.map(({ label }) => label).sort(), run.output).toEqual([...breaks].sort());
	expect(run.code).toBe(breaks.length > 0 ? 1 : 0);
	expect(run.stdout.includes('ALL CHECKS PASSED')).toBe(breaks.length === 0);
	if (breaks.length > 0) expect(run.stdout).toContain(`${breaks.length} CHECK(S) FAILED`);
	expect(await everyRow(url)).toEqual(before);
	return run;
}

async function world(rows) {
	const url = await migrated();
	await store(url, rows);
	return url;
}

/** The same database with the tenancy rule on channels taken out or replaced. */
async function withoutContract(rows, replacement) {
	const url = empty();
	const schema = await withDatabase(await migrated(), async (client) => (await client.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'table' DESC, rowid")).rows);
	await withDatabase(url, (client) => client.executeMultiple(schema.map(({ sql }) => `${sql.replace(CONTRACT, replacement)};`).join('\n')));
	await store(url, rows);
	return url;
}

test('a database whose tenancy rules hold passes every check', async () => {
	await fc.assert(fc.asyncProperty(healthyArb, async (rows) => { await expectFailures(await world(rows), []); }), { numRuns: 100 });
}, 70_000);

test('each broken rule is named with the offending row, and the other rules are still checked', async () => {
	const healthy = await probe(await world({}));
	await fc.assert(
		fc.asyncProperty(healthyArb, fc.nat(), async (rows, start) => {
			for (let i = 0; i < 4; i++) {
				const violation = VIOLATIONS[(start + i * 3) % VIOLATIONS.length];
				const url = await world(rows);
				await store(url, violation.rows(rows.users[0].id));
				const run = await expectFailures(url, violation.breaks);
				expect(run.labels).toEqual(healthy.labels);
				for (const { detail } of run.failed) expect(detail).toContain(violation.names ?? 'bad');
			}
		}),
		{ numRuns: 100 }
	);
}, 260_000);

test('a database without the channel rule fails both checks, and the probe row is removed again', async () => {
	await fc.assert(
		fc.asyncProperty(healthyArb, fc.boolean(), async (rows, violated) => {
			const extra = violated ? { channels: [...rows.channels, channel('UC-bad', null, rows.users[0].id)] } : {};
			const url = await withoutContract({ ...rows, ...extra }, 'CHECK (1)');
			const run = await expectFailures(url, [CONTRACT_DDL, CONTRACT_BITES, ...(violated ? ['zero channels with user_id set and org_id NULL'] : [])]);
			expect(run.stdout).toMatch(/PASS {2}probe row is gone/);
		}),
		{ numRuns: 100 }
	);
}, 140_000);

test('a probe row refused for any other reason is no proof of the channel rule', async () => {
	await fc.assert(
		fc.asyncProperty(healthyArb, async (rows) => {
			const other = await expectFailures(await withoutContract(rows, 'CONSTRAINT "other_rule" CHECK (length("title") > 1)'), [CONTRACT_DDL, CONTRACT_BITES]);
			expect(other.failed.find(({ label }) => label === CONTRACT_BITES).detail).toContain('other_rule');
			const url = await world(rows);
			await withDatabase(url, (client) => client.execute('DROP TABLE channels'));
			const run = await probe(url);
			expect(run.code).toBe(1);
			expect(run.failed.map(({ label }) => label)).toEqual(expect.arrayContaining([CONTRACT_DDL, CONTRACT_BITES, 'zero rules with channel_id missing from channels']));
			expect(run.stdout).toContain(`${run.failed.length} CHECK(S) FAILED`);
		}),
		{ numRuns: 100 }
	);
}, 180_000);

test('without a database address the probe fails and says so', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(undefined, ''), fc.option(fc.stringMatching(/^[a-z0-9]{1,20}$/), { nil: undefined }), async (address, token) => {
			const env = Object.fromEntries(Object.entries({ TURSO_DATABASE_URL: address, TURSO_AUTH_TOKEN: token }).filter(([, value]) => value !== undefined));
			expect(await runScript('verify-tenancy', { env })).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('TURSO_DATABASE_URL') });
		})
	);
}, 180_000);
