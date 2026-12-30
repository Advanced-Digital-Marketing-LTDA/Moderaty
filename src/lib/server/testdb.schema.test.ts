// The unit tests run on a hand-written schema. Every failure and credit test is
// only as good as that schema, so it must match what the migrations build.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@libsql/client';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createMigratedDb } from '../../../e2e/support/migrated-db.mjs';
import { createTestDb } from './testdb';

let fixture: Client;
let migrated: Client;
const directory = mkdtempSync(join(tmpdir(), 'moderaty-schema-'));

beforeAll(async () => {
	fixture = (await createTestDb()).client;
	migrated = await createMigratedDb(`file:${join(directory, 'migrated.db')}`);
});

afterAll(() => {
	fixture.close();
	migrated.close();
	rmSync(directory, { recursive: true, force: true });
});

const rows = async (client: Client, sql: string) => (await client.execute(sql)).rows.map((row) => ({ ...row }));
const text = (value: unknown) => (value === null ? null : String(value).toLowerCase().replace(/[\s"`()]/g, ''));

async function tables(client: Client) {
	return (await rows(client, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
		.map((row) => String(row.name))
		.filter((name) => name !== '__drizzle_migrations')
		.sort();
}

async function shape(client: Client, table: string) {
	const columns = (await rows(client, `PRAGMA table_info(${table})`))
		// SQLite fills a null INTEGER primary key itself, so NOT NULL on one changes nothing.
		.map((c) => `${c.name} ${text(c.type)} notnull=${c.pk && text(c.type) === 'integer' ? 'n/a' : c.notnull} default=${text(c.dflt_value)} pk=${c.pk}`)
		.sort();
	const unique: string[] = [];
	for (const index of await rows(client, `PRAGMA index_list(${table})`)) {
		// Plain indexes change speed only; unique ones change what the database accepts.
		if (!index.unique) continue;
		const names = (await rows(client, `PRAGMA index_info(${index.name})`)).map((c) => String(c.name));
		const [definition] = await rows(client, `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = '${index.name}'`);
		// The migrations qualify column names in partial indexes with the table name.
		const where = index.partial ? text(String(definition.sql).split(/\bWHERE\b/i)[1])?.replaceAll(`${table}.`, '') : null;
		unique.push(`${names.join(',')} where=${where}`);
	}
	const foreignKeys = (await rows(client, `PRAGMA foreign_key_list(${table})`))
		.map((f) => `${f.from} -> ${f.table}.${f.to} delete=${f.on_delete} update=${f.on_update}`)
		.sort();
	return [...columns, ...unique.sort().map((u) => `unique ${u}`), ...foreignKeys];
}

describe('test database schema', () => {
	test('every table the tests use has the columns, unique keys and foreign keys the migrations build', async () => {
		const names = await tables(fixture);
		const built = await tables(migrated);
		const differences: Record<string, unknown> = {};
		for (const name of names) {
			if (!built.includes(name)) {
				differences[name] = 'not built by the migrations';
				continue;
			}
			const [expected, actual] = [await shape(migrated, name), await shape(fixture, name)];
			const onlyMigrations = expected.filter((line) => !actual.includes(line));
			const onlyTestDb = actual.filter((line) => !expected.includes(line));
			if (onlyMigrations.length + onlyTestDb.length) differences[name] = { onlyMigrations, onlyTestDb };
		}
		expect(names.length).toBeGreaterThan(0);
		expect(differences).toEqual({});
	});
});
