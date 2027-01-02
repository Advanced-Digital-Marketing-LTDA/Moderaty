import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import fc from 'fast-check';
import { expect, test } from 'vitest';

import { isoTimestampArb } from '$lib/server/testarbitraries';
import { expectSound, insertRow, rowsIn, rowsOf, schemaBefore } from './migrationTestUtils';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const folder = join(root, 'drizzle');
const journal = JSON.parse(readFileSync(join(folder, 'meta/_journal.json'), 'utf8')) as { entries: { idx: number; tag: string; when: number }[] };
const sqlFile = (tag: string) => readFileSync(join(folder, tag + '.sql'), 'utf8');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

test('keeps main migration identities and snapshot ancestry unchanged', () => {
	const pinned = [
		{ idx: 59, tag: '0059_feedback_digests_pending_idx', when: 1790943374789, sha: '899c27bd3f8245dbdb51b7c4011676e53edb313c3edbcf337d4401e5d18b556c' },
		{ idx: 60, tag: '0060_preview_attempted_at', when: 1790965471083, sha: '24d124bc6099f80457dbde07f69b0429eeb3c3853846aae9c50b1808c6ce7e47' },
		{ idx: 61, tag: '0061_contact_message_delivery' }
	];
	fc.assert(
		fc.property(fc.constantFrom(...pinned), ({ sha, ...entry }) => {
			expect(journal.entries[entry.idx]).toMatchObject(entry);
			expect(journal.entries[entry.idx].when).toBeGreaterThan(journal.entries[entry.idx - 1].when);
			if (sha) expect(hash(sqlFile(entry.tag))).toBe(sha);
		}),
		{ numRuns: 100 }
	);
	const snapshot = JSON.parse(readFileSync(join(folder, 'meta/0061_snapshot.json'), 'utf8'));
	expect(snapshot.prevId).toBe('17ae629c-3fe8-4011-a60c-aa9c3b7dc69d');
	expect(snapshot.tables.feedback_digests.columns.attempted_at).toMatchObject({ type: 'text', notNull: false });
	expect(snapshot.tables.feedback_digests.indexes.feedback_digests_pending_idx).toBeDefined();
});

// A database at any release that has the contact form, up to the one before messages were delivered.
const FIRST = journal.entries.findIndex((entry) => entry.tag === '0028_contact_submissions_pending_email_unique') + 1;
const LAST = journal.entries.findIndex((entry) => entry.tag === '0061_contact_message_delivery');

test('requests, previews, comments and handles from any earlier release survive the upgrade, none is queued for a mail, and the deploy check passes', async () => {
	const requestsArb = await rowsOf(`${journal.entries[FIRST].tag}.sql`, 'contact_submissions', { status: fc.constantFrom('pending', 'verified') });
	const commentsArb = await rowsOf(`${journal.entries[FIRST].tag}.sql`, 'comments', { status: fc.constantFrom('published', 'pending', 'restoring') });
	// The last release before the upgrade is the only one with every earlier column, so it is drawn often.
	const releaseArb = fc.oneof(fc.constant(LAST), fc.integer({ min: FIRST, max: LAST }));
	const stopArb = fc.tuple(releaseArb, requestsArb, commentsArb, isoTimestampArb, fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { maxLength: 3 }), fc.constantFrom('dry-run-pending', 'complete'));
	await fc.assert(
		fc.asyncProperty(stopArb, async ([at, requests, comments, attemptedAt, handles, state]) => {
			const dir = mkdtempSync(join(tmpdir(), 'contact-upgrade-'));
			const url = `file:${join(dir, 'fixture.db')}`;
			const client = createClient({ url });
			try {
				await client.executeMultiple(await schemaBefore(`${journal.entries[at].tag}.sql`));
				for (const entry of journal.entries.slice(0, at)) await insertRow(client, '__drizzle_migrations', { hash: hash(sqlFile(entry.tag)), created_at: entry.when });
				const digests = (await client.execute("SELECT name FROM sqlite_master WHERE name = 'feedback_digests'")).rows.length > 0;
				const timed = (await client.execute("SELECT 1 FROM pragma_table_info('feedback_digests') WHERE name = 'attempted_at'")).rows.length > 0;
				const digest = { channel_id: 'channel', window_start: 'start', window_end: 'end', status: state, ...(timed && { attempted_at: attemptedAt }) };
				if (digests) await insertRow(client, 'feedback_digests', digest);
				for (const request of requests) await insertRow(client, 'contact_submissions', request);
				for (const comment of comments) await insertRow(client, 'comments', comment);
				for (const handle of handles) await insertRow(client, 'channel_allowed_handles', { channel_id: 'channel', handle });

				await migrate(drizzle(client), { migrationsFolder: folder });
				const kept = await rowsIn(client, 'contact_submissions');
				expect(kept).toHaveLength(requests.length);
				expect(kept).toEqual(expect.arrayContaining(requests.map((request) => ({ ...request, message: null, notification_due_at: null, notification_claim: null, notification_sent_at: null }))));
				expect(await rowsIn(client, 'feedback_digests')).toEqual(digests ? [expect.objectContaining({ attempted_at: null, ...digest })] : []);
				const stored = await rowsIn(client, 'comments');
				expect(stored).toHaveLength(comments.length);
				expect(stored).toEqual(expect.arrayContaining(comments.map((comment) => expect.objectContaining({ restore_intent_id: null, ...comment }))));
				expect((await rowsIn(client, 'channel_allowed_handles')).map((row) => row.handle).sort()).toEqual([...handles].sort());
				await expectSound(client);
				const recorded = await rowsIn(client, '__drizzle_migrations');
				expect(recorded).toHaveLength(journal.entries.length);
				await migrate(drizzle(client), { migrationsFolder: folder });
				expect(await rowsIn(client, '__drizzle_migrations')).toEqual(recorded);
				expect(execFileSync(process.execPath, ['scripts/verify-migrations.mjs'], { cwd: root, env: { ...process.env, TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: '' }, encoding: 'utf8' })).toContain('verify-migrations: PASS');
			} finally {
				client.close();
				rmSync(dir, { recursive: true, force: true });
			}
		}),
		{ numRuns: 100 }
	);
	// Each case migrates a database and runs the deploy check as its own process.
}, 180_000);
