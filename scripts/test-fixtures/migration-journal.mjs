// Test-only: a build's migrations on disk, and a database that records some.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { withDatabase } from './run-script.mjs';

/** The name the migrator records a migration under. */
export const hashOf = (sql) => createHash('sha256').update(sql).digest('hex');

/** Gives migrations their file names, in order. */
export const named = (files) => files.map((sql, i) => ({ tag: `${String(i).padStart(4, '0')}_step`, sql }));

/** Migrations with any text: the bookkeeping only compares files. */
export const migrationsArb = (minLength) => fc.uniqueArray(fc.string({ minLength: 1, maxLength: 30 }), { minLength, maxLength: 5 }).map(named);

/** Writes migrations and their journal into a folder; returns the journal's folder. */
export function writeMigrations(root, migrations) {
	const metaDir = join(root, 'meta');
	mkdirSync(metaDir, { recursive: true });
	const entries = migrations.map(({ tag }, idx) => ({ idx, version: '6', when: idx + 1, tag, breakpoints: true }));
	writeFileSync(join(metaDir, '_journal.json'), JSON.stringify({ version: '7', dialect: 'sqlite', entries }));
	for (const { tag, sql } of migrations) writeFileSync(join(root, `${tag}.sql`), sql);
	return metaDir;
}

/** Records hashes as applied, in the table that the migrator makes. */
export const recordHashes = (url, hashes) => withDatabase(url, async (client) => {
	await client.execute('CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)');
	for (const hash of hashes) await client.execute({ sql: 'INSERT INTO __drizzle_migrations (hash) VALUES (?)', args: [hash] });
});

/** The hashes a database records, oldest first. */
export const recordedHashes = (url) => withDatabase(url, async (client) => (await client.execute('SELECT hash FROM __drizzle_migrations ORDER BY rowid')).rows.map((row) => row.hash));
