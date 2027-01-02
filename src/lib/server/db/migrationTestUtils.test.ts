import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

import { applyMigration, closeMigratedDbs, databaseBefore, expectOnlyAdds, expectTenancyContract, insertRow, migrationStatements, schemaBefore, tableStates } from './migrationTestUtils';

// A migration file made up by a test; null reads the real files.
const madeUp = vi.hoisted(() => ({ sql: null as string | null }));
vi.mock('node:fs', async (importOriginal) => {
	const original = await importOriginal<typeof import('node:fs')>();
	return { ...original, readFileSync: (...args: Parameters<typeof original.readFileSync>) => madeUp.sql ?? original.readFileSync(...args) };
});

const CONTRACT = '0013_channels_org_contract.sql';
const wordArb = fc.stringMatching(/^[a-z]{1,8}$/);

afterEach(() => {
	madeUp.sql = null;
	closeMigratedDbs();
});

test('a migration file reads as its statements, in order and word for word, without comments or empty parts', () => {
	const statementArb = fc.array(wordArb, { minLength: 1, maxLength: 4 }).map((words) => `CREATE ${words.join('\n\t')};`);
	const commentArb = fc.tuple(fc.constantFrom('', '  ', '\t'), fc.constantFrom('--', '-- '), wordArb).map((parts) => parts.join(''));
	const partArb = fc.record({ above: fc.array(commentArb, { maxLength: 2 }), statement: fc.option(statementArb), below: fc.array(commentArb, { maxLength: 2 }) });
	fc.assert(
		fc.property(fc.array(partArb, { minLength: 1, maxLength: 5 }), (parts) => {
			madeUp.sql = parts.map(({ above, statement, below }) => [...above, ...(statement === null ? [] : [statement]), ...below].join('\n')).join('\n--> statement-breakpoint\n');
			expect(migrationStatements('made-up.sql')).toEqual(parts.flatMap(({ statement }) => statement ?? []));
		})
	);
});

test('a migrated database holds its seed, checks references, and is closed with all the others, once', async () => {
	const schema = await schemaBefore(CONTRACT);
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(wordArb, { maxLength: 4 }), fc.integer({ min: 1, max: 3 }), async (ids, count) => {
			const inserts = ids.map((id) => `INSERT INTO channels (id, title, refresh_token_enc) VALUES ('${id}', 'title', 'token');`).join('');
			const clients = [];
			for (let i = 0; i < count; i++) clients.push(await applyMigration(schema, CONTRACT, inserts));
			for (const client of clients) {
				expect((await client.execute('SELECT id FROM channels ORDER BY id')).rows.map((row) => row.id)).toEqual([...ids].sort());
				expect((await client.execute('PRAGMA foreign_keys')).rows).toEqual([{ foreign_keys: 1 }]);
				await expectTenancyContract(client);
				expect((await client.execute('SELECT id FROM channels')).rows).toHaveLength(ids.length);
			}
			closeMigratedDbs();
			closeMigratedDbs();
			for (const client of clients) await expect(client.execute('SELECT 1')).rejects.toThrow(/CLIENT_CLOSED/);
			await expect((await databaseBefore(CONTRACT)).execute('SELECT 1')).resolves.toBeDefined();
			closeMigratedDbs();
		}),
		{ numRuns: 100 }
	);
});

test('the checks used on migrations refuse a database without the contract, and any loss or unannounced change', async () => {
	await expect(expectTenancyContract(await databaseBefore(CONTRACT))).rejects.toThrow();
	await schemaBefore(CONTRACT);
	const changes: [string, string][] = [
		['DROP TABLE rules;', 'removed the table rules'],
		['DELETE FROM channels;', 'rows of channels'],
		["UPDATE channels SET title = 'other';", 'rows of channels'],
		['DROP INDEX channels_user_id_idx;', 'earlier indexes of channels'],
		['ALTER TABLE channels DROP COLUMN cursor;', 'earlier columns of channels'],
		['ALTER TABLE channels ADD surprise text;', 'channels']
	];
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...changes), wordArb, async ([sql, complaint], id) => {
			madeUp.sql = sql;
			const existing = { channels: [{ id, title: 'title', refresh_token_enc: 'token', cursor: 'here' }] };
			await expect(expectOnlyAdds(CONTRACT, existing, {})).rejects.toThrow(complaint);
			madeUp.sql = 'CREATE TABLE fresh (id text);';
			expect((await expectOnlyAdds(CONTRACT, existing, {})).created).toEqual(['fresh']);
			closeMigratedDbs();
		}),
		{ numRuns: 100 }
	);
});

test('a unique rule written inside a table is part of its state', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(wordArb, { minLength: 2, maxLength: 4 }), async (words) => {
			const client = await databaseBefore(CONTRACT);
			const columns = words.map((word) => `c_${word}`);
			await client.execute(`CREATE TABLE ruled (${columns.map((column) => `${column} text`).join(', ')}, UNIQUE (${columns[0]}))`);
			const { indexes } = (await tableStates(client)).ruled;
			expect(indexes).toHaveLength(1);
			expect(indexes[0]).toContain(columns[0]);
			closeMigratedDbs();
		}),
		{ numRuns: 100 }
	);
});

test('a rebuilt table that loses a CHECK rule or a reference is refused', async () => {
	const latest = '0080_signup_alerts.sql';
	const client = await databaseBefore(latest);
	const losses = [{ table: 'channels', complaint: 'CHECK rules of channels' }, { table: 'sessions', complaint: 'references of sessions' }];
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...losses), wordArb, async ({ table, complaint }, word) => {
			madeUp.sql = null;
			const [{ sql }] = (await client.execute(`SELECT sql FROM sqlite_master WHERE name = '${table}'`)).rows;
			// The same columns, without the constraints written after them.
			const bare = String(sql).replace(/^CREATE TABLE \S+/, `CREATE TABLE t_${word}`).replace(/,\s*(CONSTRAINT|FOREIGN KEY)[\s\S]*(?=\n\))/, '');
			madeUp.sql = [bare, `DROP TABLE ${table}`, `ALTER TABLE t_${word} RENAME TO ${table}`].join(';\n--> statement-breakpoint\n');
			await expect(expectOnlyAdds(latest, {}, {})).rejects.toThrow(complaint);
		}),
		{ numRuns: 100 }
	);
});

test('a row can only go where a table takes it', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z0-9]{1,12}$/), async (name) => {
			const client = await databaseBefore(CONTRACT);
			await expect(insertRow(client, 'channels', { id: name })).rejects.toThrow(/NOT NULL/);
			await expect(schemaBefore(`9999_${name}.sql`)).rejects.toThrow('no such migration');
			closeMigratedDbs();
		}),
		{ numRuns: 100 }
	);
});
