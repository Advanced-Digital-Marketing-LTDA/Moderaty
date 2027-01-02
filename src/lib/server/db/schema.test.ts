import type { Client } from '@libsql/client';
import { is, SQL } from 'drizzle-orm';
import { getTableConfig, SQLiteSyncDialect, SQLiteTable, type SQLiteColumn } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

import { closeMigratedDbs, latestDatabase } from './migrationTestUtils';

// Every query is built from the schema and every row lives in the database the
// migrations built, so the two must describe the same tables.

let client: Client;
let tables: SQLiteTable[];

// The database's DDL is built once and kept. Building it here, not in the first test's setup,
// keeps that one-time work from being counted as covered by that test alone.
beforeAll(async () => {
	await latestDatabase();
	closeMigratedDbs();
});

// The schema is loaded inside each test, so that planted faults in its module
// body are attributed to every test that reads it.
beforeEach(async () => {
	vi.resetModules();
	tables = Object.values(await import('./schema')).flatMap((value: unknown) => (is(value, SQLiteTable) ? [value] : []));
	client = await latestDatabase();
});

afterEach(closeMigratedDbs);

const dialect = new SQLiteSyncDialect();
/** SQL as written in either place, without quoting, table names, outer brackets or case. */
const plain = (sql: string, table = '') => sql.replace(/["`]/g, '').replaceAll(`${table}.`, '').replace(/^\((.*)\)$/, '$1').replace(/\s+/g, ' ').trim().toLowerCase();
const sqlOf = (value: SQL, table: string) => plain(dialect.sqlToQuery(value.inlineParams()).sql, table);
const read = async (sql: string) => (await client.execute(sql)).rows;
const nameOf = (table: SQLiteTable) => getTableConfig(table).name;

async function inEveryTable(check: (table: SQLiteTable, name: string) => Promise<[unknown, unknown]>): Promise<void> {
	const described: Record<string, unknown> = {};
	const built: Record<string, unknown> = {};
	for (const table of tables) [described[nameOf(table)], built[nameOf(table)]] = await check(table, nameOf(table));
	expect(described).toEqual(built);
}

function defaultOf(column: SQLiteColumn, table: string): string | null {
	if (!column.hasDefault || column.default === undefined) return null;
	if (is(column.default, SQL)) return sqlOf(column.default, table);
	return typeof column.default === 'string' ? `'${column.default}'` : String(Number(column.default));
}

async function ddlOf(table: string): Promise<string> {
	return String((await read(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${table}'`))[0]?.sql);
}

async function indexesOf(table: string) {
	const indexes: Record<string, object> = {};
	for (const index of await read(`SELECT l.name, l."unique" AS only, m.sql FROM pragma_index_list('${table}') l JOIN sqlite_master m ON m.name = l.name WHERE m.sql IS NOT NULL OR l.origin = 'u'`)) {
		const columns = (await read(`PRAGMA index_info('${index.name}')`)).map((column) => column.name);
		indexes[String(index.name)] = { unique: index.only === 1, columns, where: / where (.*)$/i.exec(plain(String(index.sql), table))?.[1] ?? null };
	}
	return indexes;
}

test('the code and the database know the same tables', async () => {
	const built = (await read("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'")).map((table) => table.name);
	expect(tables.map(nameOf).sort()).toEqual(built.sort());
});

test('every column the code reads is there with the same type, key, default and need for a value, and an extra one may stay empty', async () => {
	await inEveryTable(async (table, name) => {
		const { columns, primaryKeys } = getTableConfig(table);
		const keys = primaryKeys[0]?.columns.map((column) => column.name) ?? columns.filter((column) => column.primary).map((column) => column.name);
		const built = await read(`PRAGMA table_info('${name}')`);
		const extra = built.filter((row) => !columns.some((column) => column.name === row.name));
		expect(extra.filter((row) => row.notnull && row.dflt_value === null)).toEqual([]);
		const described = columns.map((column) => ({
			name: column.name,
			type: column.getSQLType().toUpperCase(),
			required: column.notNull,
			key: keys.indexOf(column.name) + 1,
			default: defaultOf(column, name),
			countsUp: 'autoIncrement' in column && column.autoIncrement === true
		}));
		const countsUp = /autoincrement/i.test(await ddlOf(name));
		const rows = built.filter((row) => !extra.includes(row)).map((row) => ({
			name: row.name,
			type: String(row.type).toUpperCase(),
			// SQLite numbers an integer key itself, so it is never empty.
			required: row.notnull === 1 || (row.pk === 1 && String(row.type).toUpperCase() === 'INTEGER'),
			key: row.pk,
			default: row.dflt_value === null ? null : plain(String(row.dflt_value), name),
			countsUp: countsUp && row.pk === 1
		}));
		const byName = (a: { name: unknown }, b: { name: unknown }) => (String(a.name) < String(b.name) ? -1 : 1);
		return [described.sort(byName), rows.sort(byName)];
	});
});

test('every index and unique key the code names exists as described, and none is unknown to it', async () => {
	await inEveryTable(async (table, name) => {
		const { columns, indexes } = getTableConfig(table);
		const described = Object.fromEntries([
			...indexes.map(({ config }) => [config.name, { unique: config.unique, columns: config.columns.map((column) => (column as SQLiteColumn).name), where: config.where ? sqlOf(config.where, name) : null }]),
			...columns.filter((column) => column.isUnique).map((column) => [column.uniqueName, { unique: true, columns: [column.name], where: null }])
		]);
		return [described, await indexesOf(name)];
	});
});

test('rows point to the same tables, and go with them in the same way', async () => {
	await inEveryTable(async (table, name) => {
		const described = getTableConfig(table).foreignKeys.map((key) => {
			const { columns, foreignTable, foreignColumns } = key.reference();
			return [columns.map((column) => column.name).join(), nameOf(foreignTable), foreignColumns.map((column) => column.name).join(), (key.onDelete ?? 'no action').toLowerCase()].join(' ');
		});
		const built = (await read(`PRAGMA foreign_key_list('${name}')`)).map((key) => [key.from, key.table, key.to, String(key.on_delete).toLowerCase()].join(' '));
		return [described.sort(), built.sort()];
	});
});

test('the database enforces every rule the code states', async () => {
	await inEveryTable(async (table, name) => {
		const described = getTableConfig(table).checks.map((check) => `constraint ${check.name} check(${sqlOf(check.value, name)})`);
		const ddl = plain(await ddlOf(name), name).replaceAll(`__new_${name}.`, '');
		return [described.sort(), (ddl.match(/constraint \w+ check\((?:[^()]|\([^()]*\))*\)/g) ?? []).sort()];
	});
});

test('nothing kept for feedback says who wrote a comment', () => {
	const feedback = tables.filter((table) => /feedback|finding/.test(nameOf(table)));
	fc.assert(
		fc.property(fc.constantFrom(...feedback), (table) => {
			expect(getTableConfig(table).columns.map((column) => column.name).filter((name) => /author|handle|avatar/.test(name))).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});
