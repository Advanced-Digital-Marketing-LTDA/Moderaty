// Test support: a database built the way a deployment builds it, from the legacy
// base schema plus every migration. Never imported by app code.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';

/** @param {string} url */
export async function createMigratedDb(url) {
	const client = createClient({ url });
	await client.executeMultiple(await readFile(new URL('./legacy-base-schema.sql', import.meta.url), 'utf8'));
	await migrate(drizzle(client), { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) });
	return client;
}
