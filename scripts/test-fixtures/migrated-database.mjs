// Test-only: a database file with every migration applied, as the deploy
// leaves it. The migrations run once per test file; each database is a copy.
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { insertRow, legacySchema, rowsIn } from '../../src/lib/server/db/migrationTestUtils';
import { temporaryFolders, withDatabase } from './run-script.mjs';

/** Returns a function that makes a new migrated database on each call and gives its address. */
export function migratedDatabases(name) {
	const folder = temporaryFolders(name);
	let template;
	const build = async () => {
		const path = join(folder(), 'template.db');
		await withDatabase(`file:${path}`, async (client) => {
			await client.executeMultiple(legacySchema());
			await migrate(drizzle(client), { migrationsFolder: fileURLToPath(new URL('../../drizzle/', import.meta.url)) });
		});
		return path;
	};
	return async () => {
		template ??= build();
		const path = join(folder(), 'test.db');
		copyFileSync(await template, path);
		return `file:${path}`;
	};
}

/** Every row of every table, to tell whether a script changed anything. */
export const everyRow = (url) => withDatabase(url, async (client) => {
	const rows = {};
	const { rows: tables } = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
	for (const { name } of tables) rows[name] = await rowsIn(client, name);
	return rows;
});

/** Stores rows by table, in the order given, even where a reference leads nowhere. */
export const store = (url, seed) => withDatabase(url, async (client) => {
	await client.execute('PRAGMA foreign_keys = OFF');
	for (const [table, rows] of Object.entries(seed)) {
		for (const row of rows) await insertRow(client, table, row);
	}
});
