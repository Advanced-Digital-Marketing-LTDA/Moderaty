import { readdirSync, readFileSync } from 'node:fs';

import { createClient, type Client, type InValue, type Row } from '@libsql/client';
import fc from 'fast-check';
import { expect } from 'vitest';

import { isoTimestampArb } from '$lib/server/testarbitraries';

/**
 * Loads a drizzle migration SQL file and splits it into executable
 * statements: split on the `--> statement-breakpoint` marker, strip `--`
 * comment lines, drop empties. Shared by the migration behavior tests.
 *
 * @param file - The migration file name inside `drizzle/` (e.g. `0013_channels_org_contract.sql`)
 * @returns The migration's statements in execution order
 */
export function migrationStatements(file: string): string[] {
	const migration = readFileSync(new URL(`../../../../drizzle/${file}`, import.meta.url), 'utf8');
	return migration
		.split('--> statement-breakpoint')
		.map((chunk) =>
			chunk
				.split('\n')
				.filter((line) => !line.trimStart().startsWith('--'))
				.join('\n')
				.trim()
		)
		.filter((chunk) => chunk.length > 0);
}

const alphabetically = (a: unknown, b: unknown) => String(a).localeCompare(String(b));

// Every client opened via applyMigration is tracked here so
// closeMigratedDbs can close them all — even when an assertion fails
// mid-test. Register `afterEach(closeMigratedDbs)` in each test file.
const openClients: Client[] = [];

/**
 * Builds an in-memory database at a migration's pre-state (DDL plus optional
 * seed), applies the named migration's statements in order, and returns the
 * open client. The client is tracked for closeMigratedDbs.
 *
 * @param preDdl - DDL (plus indexes) for the pre-migration schema shape
 * @param migrationFile - The migration file name inside `drizzle/`
 * @param seedSql - Optional seed statements executed after the DDL
 * @returns The open, migrated in-memory client
 */
export async function applyMigration(preDdl: string, migrationFile: string, seedSql = ''): Promise<Client> {
	const client = createClient({ url: ':memory:' });
	openClients.push(client);
	await client.execute('PRAGMA foreign_keys = ON');
	await client.executeMultiple(preDdl + seedSql);
	for (const statement of migrationStatements(migrationFile)) await client.execute(statement);
	return client;
}

/**
 * Closes every client opened via applyMigration. Pass to vitest's afterEach.
 */
export function closeMigratedDbs(): void {
	for (const client of openClients.splice(0)) client.close();
}

/**
 * Asserts the channels_org_requires_owner tenancy contract rejects an owned
 * channel with no org. Re-run after every channels migration so a rebuild
 * that drops the CHECK cannot slip through.
 *
 * @param client - A migrated in-memory client from applyMigration
 */
export async function expectTenancyContract(client: Client): Promise<void> {
	await expect(
		client.execute(
			"INSERT INTO channels (id, user_id, title, refresh_token_enc) VALUES ('UCbad', 'user-1', 'Bad', 'enc-b')"
		)
	).rejects.toThrow(/channels_org_requires_owner/);
}

// ---------------------------------------------------------------------------
// The database a deployment has when a migration reaches it
// ---------------------------------------------------------------------------

/** Column values by name; a column left out takes its default. */
export type Values = Record<string, InValue>;
/** Rows to store, by table, in an order that keeps foreign keys valid. */
export type Seed = Record<string, Values[]>;

export const MIGRATION_FILES = readdirSync(new URL('../../../../drizzle', import.meta.url)).filter((file) => file.endsWith('.sql')).sort();
const schemas = new Map<string, Promise<string>>();

/** The tables from before the first migration, as the deployments have them. */
export const legacySchema = (): string => readFileSync(new URL('../../../../e2e/support/legacy-base-schema.sql', import.meta.url), 'utf8');

async function buildSchemaBefore(migrationFile: string): Promise<string> {
	const reached = MIGRATION_FILES.indexOf(migrationFile);
	if (reached < 0) throw new Error(`no such migration: ${migrationFile}`);
	const client = createClient({ url: ':memory:' });
	try {
		await client.executeMultiple(legacySchema());
		await client.execute('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC)');
		for (const file of MIGRATION_FILES.slice(0, reached)) {
			for (const statement of migrationStatements(file)) await client.execute(statement);
		}
		const { rows } = await client.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'table' DESC, rowid");
		return rows.map((row) => `${row.sql};`).join('\n');
	} finally {
		client.close();
	}
}

/**
 * The DDL of the real database right before a migration: the legacy base
 * schema plus every earlier migration. Built once per file.
 */
export function schemaBefore(migrationFile: string): Promise<string> {
	const known = schemas.get(migrationFile);
	if (known) return known;
	const built = buildSchemaBefore(migrationFile);
	schemas.set(migrationFile, built);
	return built;
}

/** Runs a migration's statements, as a deployment does. */
export async function runMigration(client: Client, migrationFile: string): Promise<void> {
	for (const statement of migrationStatements(migrationFile)) await client.execute(statement);
}

/** Inserts one row; columns left out take their default. */
export async function insertRow(client: Client, table: string, values: Values): Promise<void> {
	const columns = Object.keys(values);
	await client.execute({
		sql: `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
		args: Object.values(values)
	});
}

/** An empty database right before the migration, with the seed stored. Tracked for closeMigratedDbs. */
export async function databaseBefore(migrationFile: string, seed: Seed = {}): Promise<Client> {
	const client = createClient({ url: ':memory:' });
	openClients.push(client);
	await client.execute('PRAGMA foreign_keys = ON');
	await client.executeMultiple(await schemaBefore(migrationFile));
	for (const [table, rows] of Object.entries(seed)) {
		for (const row of rows) await insertRow(client, table, row);
	}
	return client;
}

/** An empty database with every migration applied. Tracked for closeMigratedDbs. */
export async function latestDatabase(): Promise<Client> {
	const last = MIGRATION_FILES[MIGRATION_FILES.length - 1];
	const client = await databaseBefore(last);
	await runMigration(client, last);
	return client;
}

/** Every row of a table as plain objects, in a stable order. */
export async function rowsIn(client: Client, table: string): Promise<Row[]> {
	const { rows } = await client.execute(`SELECT * FROM ${table}`);
	return rows.map((row) => ({ ...row })).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) as Row[];
}

/** Each CHECK rule in a table's SQL, whole. */
function checksIn(sql: string): string[] {
	return [...sql.matchAll(/\bCHECK\s*\(/gi)].map(({ index }) => {
		for (let at = sql.indexOf('(', index), depth = 0; at < sql.length; at++) {
			if (sql[at] === '(') depth++;
			else if (sql[at] === ')' && --depth === 0) return sql.slice(index, at + 1);
		}
		throw new Error(`unfinished CHECK rule in ${sql}`);
	});
}

interface TableState {
	columns: Row[];
	checks: string[];
	references: string[];
	indexes: string[];
	rows: Row[];
}

/** Every table with its columns, CHECK rules, references, indexes and rows. */
export async function tableStates(client: Client): Promise<Record<string, TableState>> {
	const { rows } = await client.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
	const states: Record<string, TableState> = {};
	for (const { name, sql: definition } of rows) {
		const table = String(name);
		const columns = (await client.execute(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY name`)).rows;
		// A unique or primary key written inside the table has no SQL of its own, so it is named by its columns.
		const listed = (await client.execute(`SELECT l.name, l.origin, m.sql FROM pragma_index_list('${table}') l LEFT JOIN sqlite_master m ON m.name = l.name`)).rows;
		const indexes: string[] = [];
		for (const { name: index, origin, sql } of listed) {
			if (sql !== null) indexes.push(String(sql));
			else indexes.push(`${origin} (${(await client.execute(`SELECT name FROM pragma_index_info('${index}')`)).rows.map((column) => column.name).join(', ')})`);
		}
		const references = (await client.execute(`SELECT "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list('${table}')`)).rows;
		states[table] = {
			columns: columns.map((column) => ({ ...column })) as Row[],
			checks: checksIn(String(definition)),
			references: references.map((reference) => JSON.stringify(reference)),
			indexes,
			rows: await rowsIn(client, table)
		};
	}
	return states;
}

/** Fails when any stored value or reference is broken. */
export async function expectSound(client: Client): Promise<void> {
	expect((await client.execute('PRAGMA foreign_key_check')).rows).toEqual([]);
	expect((await client.execute('PRAGMA integrity_check')).rows).toEqual([{ integrity_check: 'ok' }]);
}

/**
 * Runs a migration on a stored seed and fails unless it only added: every
 * earlier table, column, CHECK rule, reference, index and row is still there and unchanged, and the
 * new columns are exactly the ones named, each reading the value given on
 * every existing row.
 *
 * @param added - New columns by table, with the value (or the value for a row) that existing rows must read
 * @param freed - Tables whose references the migration removes on purpose, all of them
 * @returns The migrated client and the names of the tables the migration created
 */
export async function expectOnlyAdds(
	migrationFile: string,
	seed: Seed,
	added: Record<string, Values | ((row: Row) => Values)>,
	freed: string[] = []
): Promise<{ client: Client; created: string[] }> {
	const client = await databaseBefore(migrationFile, seed);
	const before = await tableStates(client);
	await runMigration(client, migrationFile);
	const after = await tableStates(client);
	for (const [table, old] of Object.entries(before)) {
		const now = after[table];
		if (!now) throw new Error(`${migrationFile} removed the table ${table}`);
		const extra = added[table] ?? {};
		const extraFor = (row: Row) => (typeof extra === 'function' ? extra(row) : extra);
		const oldNames = new Set(old.columns.map((column) => column.name));
		expect(now.columns.filter((column) => oldNames.has(column.name)), `earlier columns of ${table}`).toEqual(old.columns);
		expect(now.checks, `CHECK rules of ${table}`).toEqual(expect.arrayContaining(old.checks));
		expect(now.references, `references of ${table}`).toEqual(freed.includes(table) ? [] : expect.arrayContaining(old.references));
		expect(now.indexes, `earlier indexes of ${table}`).toEqual(expect.arrayContaining(old.indexes));
		const sorted = (rows: object[]) => rows.map((row) => JSON.stringify(Object.entries(row).sort(([a], [b]) => alphabetically(a, b)))).sort(alphabetically);
		expect(sorted(now.rows), `rows of ${table}`).toEqual(sorted(old.rows.map((row) => ({ ...row, ...extraFor(row) }))));
		expect(now.columns.filter((column) => !oldNames.has(column.name)).map((column) => column.name).sort(alphabetically), `new columns of ${table}`).toEqual(Object.keys(extraFor({} as Row)).sort(alphabetically));
	}
	await expectSound(client);
	return { client, created: Object.keys(after).filter((table) => !(table in before)) };
}

/** Runs a migration on a stored seed and returns the client, its references and storage checked. */
export async function migrated(migrationFile: string, seed: Seed = {}): Promise<Client> {
	const client = await databaseBefore(migrationFile, seed);
	await runMigration(client, migrationFile);
	await expectSound(client);
	return client;
}

/**
 * Fails unless SQLite finds a table's rows through the named index, on every
 * part of the condition.
 *
 * @param condition - Comparisons with `?` for the value, e.g. `channel_id=? AND action=?`
 */
export async function expectServedBy(client: Client, table: string, index: string, condition: string, where = condition): Promise<void> {
	const args = [...where].filter((letter) => letter === '?').map(() => 'x');
	const plan = await client.execute({ sql: `EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE ${where}`, args });
	expect(plan.rows.map((row) => row.detail)).toEqual([`SEARCH ${table} USING INDEX ${index} (${condition})`]);
}

// ---------------------------------------------------------------------------
// Generated rows
// ---------------------------------------------------------------------------

/** Free text, quotes and line breaks included. */
export const textArb = fc.oneof(isoTimestampArb, fc.string({ maxLength: 24 }), fc.constantFrom("it's", 'two\nlines', '[deleted]', ''));

/**
 * Rows a table can hold right before a migration, read from its real columns:
 * any value of the column's type, null where the column allows it, and no two
 * rows that a unique key would refuse.
 *
 * @param fixed - Generators for columns with a narrower meaning (references, states)
 */
export async function rowsOf(migrationFile: string, table: string, fixed: Record<string, fc.Arbitrary<InValue>> = {}): Promise<fc.Arbitrary<Values[]>> {
	const client = await databaseBefore(migrationFile);
	try {
		const { rows: columns } = await client.execute(`PRAGMA table_info(${table})`);
		if (columns.length === 0) throw new Error(`${table} does not exist before ${migrationFile}`);
		const model: Record<string, fc.Arbitrary<InValue>> = {};
		const unique: string[][] = [columns.filter((column) => Number(column.pk) > 0).map((column) => String(column.name))];
		for (const column of columns) {
			const name = String(column.name);
			const any: fc.Arbitrary<InValue> = String(column.type).toUpperCase() === 'INTEGER' ? fc.integer({ min: 0, max: 1_000_000 }) : textArb;
			model[name] = fixed[name] ?? (column.notnull || column.pk ? any : fc.option(any));
		}
		for (const index of (await client.execute(`PRAGMA index_list(${table})`)).rows) {
			if (index.unique) unique.push((await client.execute(`PRAGMA index_info('${index.name}')`)).rows.map((row) => String(row.name)));
		}
		const clash = (a: Values, b: Values) => unique.some((key) => key.length > 0 && key.every((name) => a[name] !== null && a[name] === b[name]));
		return fc.uniqueArray(fc.record(model), { maxLength: 5, comparator: clash });
	} finally {
		client.close();
	}
}

/** Points each child row at one of the parents; without parents there are no children. */
export function linked(children: Values[], column: string, parents: Values[]): Values[] {
	return parents.length === 0 ? [] : children.map((child, i) => ({ ...child, [column]: parents[i % parents.length].id }));
}

/** Channels right before a migration: one without a team has no owner either. */
export async function channelsOf(migrationFile: string, fixed: Record<string, fc.Arbitrary<InValue>> = {}): Promise<fc.Arbitrary<Values[]>> {
	const rows = await rowsOf(migrationFile, 'channels', fixed);
	return rows.map((channels) => channels.map((channel) => (channel.org_id === null ? { ...channel, user_id: null } : channel)));
}
