// The unit tests run on a hand-written schema. Every failure and credit test is
// only as good as that schema, so it must match what the migrations build.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client';
import fc from 'fast-check';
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
// SQL ignores case, spacing and quoting everywhere except inside a string literal.
const text = (value: unknown) => (value === null ? null : String(value)
	.split(/('(?:[^']|'')*')/)
	.map((part, i) => (i % 2 ? part : part.toLowerCase().replace(/[\s"`()]/g, '')))
	.join(''));

/** The expression of every CHECK constraint in a CREATE TABLE statement. */
function checks(sql: string) {
	const found: string[] = [];
	let previous = '';
	let expression = '';
	let depth = 0;
	for (const [token] of sql.matchAll(/'(?:[^']|'')*'|[()]|[^'()]+/g)) {
		if (depth === 0 && !(token === '(' && /\bcheck\s*$/i.test(previous))) {
			previous = token;
			continue;
		}
		if (token === '(') depth += 1;
		if (token === ')') depth -= 1;
		expression += token;
		if (depth === 0) {
			found.push(expression);
			expression = '';
			previous = '';
		}
	}
	return found;
}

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
	const [created] = await rows(client, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${table}'`);
	const constraints = checks(String(created.sql)).map((c) => `check ${text(c)?.replaceAll(`${table}.`, '')}`).sort();
	return [...columns, ...unique.sort().map((u) => `unique ${u}`), ...foreignKeys, ...constraints];
}

/** A one-table database whose default and check both carry the given literal. */
async function tableWith(literal: string, keyword: (sql: string) => string) {
	const client = createClient({ url: ':memory:' });
	await client.execute(`${keyword('create table')} t (v ${keyword('text default')} '${literal}', ${keyword('check')} (v <> '${literal}!'))`);
	try {
		return await shape(client, 't');
	} finally {
		client.close();
	}
}

describe('test database schema', () => {
	test('a changed literal or check is reported, and keyword case is not', async () => {
		const literal = fc.stringMatching(/^[a-zA-Z%() ]{1,12}$/).filter((s) => s.toLowerCase() !== s.toUpperCase());
		const swapCase = (s: string) => [...s].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('');
		await fc.assert(fc.asyncProperty(literal, async (value) => {
			const plain = (sql: string) => sql;
			const original = await tableWith(value, plain);
			expect(await tableWith(value, (sql) => sql.toUpperCase())).toEqual(original);
			const changed = await tableWith(swapCase(value), plain);
			for (const part of ['default=', 'check ']) {
				expect(changed.filter((line) => line.includes(part))).not.toEqual(original.filter((line) => line.includes(part)));
			}
		}), { numRuns: 100 });
	});

test('every table the tests use has the columns, keys and checks the migrations build', async () => {
		const names = await tables(fixture);
		const built = await tables(migrated);
		expect(names.length).toBeGreaterThan(0);
		// Every run compares every table, in any order.
		await fc.assert(
			fc.asyncProperty(fc.shuffledSubarray(names, { minLength: names.length }), async (order) => {
				const differences: Record<string, unknown> = {};
				for (const name of order) {
					if (!built.includes(name)) {
						differences[name] = 'not built by the migrations';
						continue;
					}
					const [expected, actual] = [await shape(migrated, name), await shape(fixture, name)];
					const onlyMigrations = expected.filter((line) => !actual.includes(line));
					const onlyTestDb = actual.filter((line) => !expected.includes(line));
					if (onlyMigrations.length + onlyTestDb.length) differences[name] = { onlyMigrations, onlyTestDb };
				}
				expect(differences).toEqual({});
			})
		);
	}, 180_000);
});
