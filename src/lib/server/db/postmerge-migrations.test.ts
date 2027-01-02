import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import fc from 'fast-check';
import { afterAll, expect, test } from 'vitest';
import { expectSound, insertRow, legacySchema, rowsIn, tableStates } from './migrationTestUtils';

type Entry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };
const drizzleFile = (name: string) => readFileSync(new URL(`../../../../drizzle/${name}`, import.meta.url), 'utf8');
const journal = JSON.parse(drizzleFile('meta/_journal.json'));
const entries: Entry[] = journal.entries;
const hashOf = (entry: Entry) => createHash('sha256').update(drizzleFile(`${entry.tag}.sql`)).digest('hex');
const SCHEDULER = entries.findIndex((entry) => entry.tag === '0064_cron_workload_fairness');
const REPAIR = entries.findIndex((entry) => entry.tag === '0066_repair_scheduler_journal');
// 0009 and 0010 were dated before 0008. Every deployment is past them, and the order must hold from there on.
const ORDERED = 11;
const folders = new Map<string, string>();

/** A release's migration folder: the first `count` migrations, with or without the one a merge once left out. */
function release(count: number, leftOut = false): string {
	const known = folders.get(`${count} ${leftOut}`);
	if (known) return known;
	const folder = mkdtempSync(join(tmpdir(), 'moderaty-release-'));
	const shipped = entries.filter((entry, i) => i < count && !(leftOut && i === SCHEDULER));
	mkdirSync(join(folder, 'meta'));
	writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: shipped }));
	for (const entry of shipped) writeFileSync(join(folder, `${entry.tag}.sql`), drizzleFile(`${entry.tag}.sql`));
	folders.set(`${count} ${leftOut}`, folder);
	return folder;
}

const deploy = (client: Client, folder: string) => migrate(drizzle(client), { migrationsFolder: folder });

async function legacyDatabase(): Promise<Client> {
	const client = createClient({ url: 'file::memory:' });
	await client.executeMultiple(legacySchema());
	return client;
}

afterAll(() => {
	for (const folder of folders.values()) rmSync(folder, { recursive: true, force: true });
});

test('new migration SQL stays free of explanatory comment blocks before deployment hashes it', () => {
	const recent = entries.filter((entry) => entry.idx >= 66);
	fc.assert(
		fc.property(fc.shuffledSubarray(recent, { minLength: recent.length, maxLength: recent.length }), (order) => {
			for (const entry of order) expect(drizzleFile(`${entry.tag}.sql`), entry.tag).not.toMatch(/^--(?!>)/m);
		}),
		{ numRuns: 100 }
	);
});

test('migrations are numbered without gaps, each later than the last and built on its tables', () => {
	const shipped = entries.map((other) => [hashOf(other), String(other.when)]);
	const recorded = entries.map((entry) => drizzleFile(`${entry.tag}.sql`).match(/SELECT '([0-9a-f]{64})', (\d+)/));
	const snapshots = new Map(entries.slice(SCHEDULER).map((entry) => [entry.idx, JSON.parse(drizzleFile(`meta/${entry.tag.slice(0, 4)}_snapshot.json`))]));
	const indexes = entries.map((_, i) => i);
	fc.assert(
		fc.property(fc.shuffledSubarray(indexes, { minLength: indexes.length, maxLength: indexes.length }), (order) => {
			for (const i of order) {
				const entry = entries[i];
				expect(entry.idx).toBe(i);
				expect(entry.tag).toMatch(new RegExp(`^${String(i).padStart(4, '0')}_`));
				if (i >= ORDERED) expect(entry.when).toBeGreaterThan(Math.max(...entries.slice(0, i).map((earlier) => earlier.when)));
				// A hash a migration records by itself is that of a migration that ships.
				if (recorded[i]) expect(shipped).toContainEqual([recorded[i][1], recorded[i][2]]);
				if (i > SCHEDULER) expect(snapshots.get(i).prevId).toBe(snapshots.get(i - 1).id);
			}
		}),
		{ numRuns: 100 }
	);
});

test('whatever release a database stopped at, upgrading ends with the same tables, its rows and turn kept, and each migration recorded once', async () => {
	const fresh = await legacyDatabase();
	await deploy(fresh, release(entries.length));
	const shape = (states: Awaited<ReturnType<typeof tableStates>>) => Object.fromEntries(Object.entries(states).map(([name, { columns, indexes }]) => [name, { columns, indexes: [...indexes].sort() }]));
	const latest = shape(await tableStates(fresh));
	fresh.close();

	const stopArb = fc.oneof(
		fc.record({ count: fc.integer({ min: ORDERED, max: entries.length }), leftOut: fc.constant(false) }),
		fc.record({ count: fc.integer({ min: SCHEDULER + 2, max: REPAIR + 3 }), leftOut: fc.constant(true) })
	);
	await fc.assert(
		fc.asyncProperty(stopArb, fc.constantFrom('preview', 'live'), fc.constantFrom('restoring', 'approved'), async ({ count, leftOut }, turn, status) => {
			const client = await legacyDatabase();
			try {
				await deploy(client, release(count, leftOut));
				const hasTurn = (leftOut ? REPAIR : SCHEDULER) < count;
				if (hasTurn) await insertRow(client, 'cron_workload_state', { id: 1, next_workload: turn });
				const channel = { id: 'channel', title: 'Title', refresh_token_enc: 'token' };
				const comment = { id: 'comment', channel_id: 'channel', text: 'words', published_at: 'today', status, decided_by: 'none' };
				await insertRow(client, 'channels', channel);
				await insertRow(client, 'comments', comment);

				await deploy(client, release(entries.length));
				expect(shape(await tableStates(client))).toEqual(latest);
				expect(await rowsIn(client, 'channels')).toEqual([expect.objectContaining({ ...channel, human_recovery_cursor: null })]);
				expect(await rowsIn(client, 'comments')).toEqual([
					expect.objectContaining({ ...comment, author_name: null, author_channel_id: null, restore_intent_id: null, human_dispatch_token: null, human_dispatch_state: null })
				]);
				if (!hasTurn) await insertRow(client, 'cron_workload_state', { id: 1 });
				expect(await rowsIn(client, 'cron_workload_state')).toEqual([{ id: 1, next_workload: hasTurn ? turn : 'preview' }]);
				expect(await rowsIn(client, 'welcome_discovery')).toEqual([]);

				const recorded = async () => (await client.execute('SELECT hash FROM __drizzle_migrations')).rows.map((row) => String(row.hash)).sort();
				expect(await recorded()).toEqual(entries.map(hashOf).sort());
				await deploy(client, release(entries.length));
				expect(await recorded()).toEqual(entries.map(hashOf).sort());
				await expectSound(client);
			} finally {
				client.close();
			}
		}),
		{ numRuns: 100 }
	);
});
