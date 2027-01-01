// Demo data for local design work: it must look like real channels, leave
// every other row alone, and go away completely.
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { channelIdArb, COMMENT_STATUSES, commentTextArb } from '../src/lib/server/testarbitraries';
import { runScript, temporaryDatabases, withDatabase } from './test-fixtures/run-script.mjs';
import { everyRow, migratedDatabases, store } from './test-fixtures/migrated-database.mjs';

const migrated = migratedDatabases('seed-dev');
const unmigrated = temporaryDatabases('seed-dev-empty');
const TABLES = ['channels', 'rules', 'comments', 'moderation_actions', 'audit_log'];
const runSeed = (url, ...args) => runScript('seed-dev', { args, env: { TURSO_DATABASE_URL: url } });

/** A developer's own channels, each with a comment and a rule. */
const ownRowsArb = fc.uniqueArray(fc.tuple(channelIdArb, commentTextArb), { maxLength: 3, selector: ([id]) => id }).map((channels) => ({
	channels: channels.map(([id]) => ({ id, title: id, refresh_token_enc: 'enc' })),
	comments: channels.map(([id, text]) => ({ id: `c-${id}`, channel_id: id, text, published_at: '2026-01-01T00:00:00Z', status: 'pending', decided_by: 'none' })),
	rules: channels.map(([id]) => ({ channel_id: id, type: 'keyword', pattern: 'x', action: 'hold' }))
}));

async function databaseWith(rows) {
	const url = await migrated();
	await store(url, rows);
	return url;
}

/** Fails unless the script refused loudly and changed no row. */
async function expectRefused(url, args, reason) {
	const before = await everyRow(url);
	const run = await runSeed(url, ...args);
	expect(run.code).toBe(1);
	expect(run.stderr).toMatch(reason);
	expect(run.stdout).toBe('');
	expect(await everyRow(url)).toEqual(before);
}

test('the demo channels are complete, inactive and nobody\'s, and a reset takes exactly them away', async () => {
	await fc.assert(
		fc.asyncProperty(ownRowsArb, async (own) => {
			const url = await databaseWith(own);
			const before = await everyRow(url);
			const run = await runSeed(url);
			expect(run, run.output).toMatchObject({ code: 0, stderr: '' });
			const after = await everyRow(url);
			const added = Object.fromEntries(Object.entries(after).map(([table, rows]) => [table, rows.filter((row) => !before[table].some((old) => JSON.stringify(old) === JSON.stringify(row)))]));
			for (const [table, rows] of Object.entries(after)) expect(rows.length).toBe(before[table].length + added[table].length);
			expect(Object.keys(added).filter((table) => added[table].length > 0).sort()).toEqual([...TABLES].sort());

			// More than one, so that an account with several channels can be tried out.
			expect(added.channels.length).toBeGreaterThan(1);
			// No real channel or comment has such an id, so demo rows are always told apart.
			for (const { id } of [...added.channels, ...added.comments]) expect(id).toMatch(/^seed-./);
			for (const channel of added.channels) {
				expect(channel).toMatchObject({ active: 0, user_id: null, org_id: null });
				const of = (table) => added[table].filter((row) => row.channel_id === channel.id);
				const comments = new Map(of('comments').map((comment) => [comment.id, comment]));
				const rules = new Set(of('rules').map((rule) => rule.id));
				expect(new Set([...comments.values()].map((comment) => comment.status))).toEqual(new Set(COMMENT_STATUSES.filter((status) => status !== 'restoring')));
				for (const comment of comments.values()) {
					expect(comment).toMatchObject({ author_channel_id: null, author_name: null });
					expect(comment.decided_by === 'rule').toBe(rules.has(comment.matched_rule_id));
					expect(comment.decided_by === 'ai').toBe(comment.ai_score !== null);
					expect(Date.parse(comment.published_at)).toBeLessThan(Date.now());
				}
				for (const row of [...of('moderation_actions'), ...of('audit_log')]) expect(comments.has(row.comment_id)).toBe(true);
				// The summary says what was stored.
				const counts = TABLES.slice(1).map((table) => of(table).length);
				const line = run.stdout.split('\n').find((text) => text.includes(channel.id));
				expect(line.split(': ')[1].match(/\d+/g).map(Number)).toEqual([1, ...counts]);
			}
			const sizes = added.channels.map((channel) => TABLES.slice(1).map((table) => added[table].filter((row) => row.channel_id === channel.id).length));
			for (const size of sizes) expect(size).toEqual(sizes[0]);

			expect(await runSeed(url, '--reset')).toMatchObject({ code: 0, stderr: '' });
			expect(await everyRow(url)).toEqual(before);
		}),
		{ numRuns: 100 }
	);
}, 230_000);

test('a seed that meets existing demo data, or fails halfway, changes nothing', async () => {
	const full = await migrated();
	await runSeed(full);
	const { channels, comments } = await everyRow(full);
	await expectRefused(full, [], /--reset/);
	await fc.assert(
		fc.asyncProperty(ownRowsArb, fc.constantFrom(...channels), fc.constantFrom(...comments), async (own, channel, comment) => {
			await expectRefused(await databaseWith({ ...own, channels: [...own.channels, channel] }), [], /--reset/);
			await expectRefused(await databaseWith({ ...own, comments: [...own.comments, { ...comment, channel_id: 'other', matched_rule_id: null }] }), [], /UNIQUE/);
		}),
		{ numRuns: 100 }
	);
}, 130_000);

test('a reset that fails on any table deletes nothing', async () => {
	const url = await migrated();
	await runSeed(url);
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...TABLES), async (table) => {
			await withDatabase(url, (client) => client.executeMultiple(`CREATE TRIGGER stop_${table} BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'kept ${table}'); END;`));
			await expectRefused(url, ['--reset'], new RegExp(`kept ${table}`));
			await withDatabase(url, (client) => client.execute(`DROP TRIGGER stop_${table}`));
		}),
		{ numRuns: 100 }
	);
}, 70_000);

test('anything but a local, migrated database and a known argument is refused', async () => {
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^[a-z-]{1,8}$/), fc.constantFrom(...TABLES), fc.constantFrom('libsql', 'https'), async (word, table, scheme) => {
			const url = await migrated();
			await expectRefused(url, [word], /usage/i);
			await expectRefused(url, ['--reset', word], /usage/i);
			for (const [address, reason] of [[`${scheme}://${word}.example`, /non-local/], ['', /TURSO_DATABASE_URL is not set/], [unmigrated(), /missing.*migrat/]]) {
				expect(await runSeed(address)).toMatchObject({ code: 1, stdout: '', stderr: expect.stringMatching(reason) });
			}
			await withDatabase(url, (client) => client.execute(`DROP TABLE ${table}`));
			await expectRefused(url, [], new RegExp(`${table}.*missing`));
		}),
		{ numRuns: 100 }
	);
}, 250_000);
