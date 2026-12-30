// Test helper: a database built the way a deployment builds it, from the legacy
// base schema plus every migration. Never imported by app code.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';

const root = new URL('../../../../', import.meta.url);

export async function createMigratedDb(url: string): Promise<Client> {
	const client = createClient({ url });
	await client.executeMultiple(readFileSync(new URL('e2e/support/legacy-base-schema.sql', root), 'utf8'));
	await migrate(drizzle(client), { migrationsFolder: fileURLToPath(new URL('drizzle', root)) });
	return client;
}
