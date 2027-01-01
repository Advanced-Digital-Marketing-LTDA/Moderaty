import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { channelsOf, closeMigratedDbs, expectOnlyAdds, expectTenancyContract, insertRow, rowsIn, textArb } from './migrationTestUtils';

const MIGRATION = '0039_feedback_digest.sql';
const TABLES = ['feedback_digests', 'feedback_findings', 'finding_evidence'];
const channels = await channelsOf(MIGRATION);
// For each digest, how many pieces of evidence each of its findings has.
const digestsArb = fc.array(fc.array(fc.nat({ max: 2 }), { maxLength: 3 }), { minLength: 1, maxLength: 3 });

afterEach(closeMigratedDbs);

test('feedback starts unset on every channel, and its tables hold no trace of who wrote a comment', async () => {
	await fc.assert(
		fc.asyncProperty(channels, async (stored) => {
			const unset = { feedback_enabled: null, feedback_cadence: null, feedback_categories: null, feedback_threshold: null, feedback_email: null, feedback_last_digest_at: null };
			const { client, created } = await expectOnlyAdds(MIGRATION, { channels: stored }, { channels: unset });
			await expectTenancyContract(client);
			expect(created.sort()).toEqual(TABLES);
			for (const table of TABLES) {
				const columns = (await client.execute(`PRAGMA table_info(${table})`)).rows.map((column) => String(column.name));
				expect(columns.filter((name) => /author|handle|avatar/.test(name))).toEqual([]);
			}
			closeMigratedDbs();
		})
	);
});

test('a window has one digest per channel, and removing a digest takes its findings and evidence and nobody else\'s', async () => {
	await fc.assert(
		fc.asyncProperty(digestsArb, textArb, fc.nat(), async (digests, channel, pick) => {
			const { client } = await expectOnlyAdds(MIGRATION, {}, { channels: { feedback_enabled: null, feedback_cadence: null, feedback_categories: null, feedback_threshold: null, feedback_email: null, feedback_last_digest_at: null } });
			const window = (i: number) => ({ channel_id: channel, window_start: `start ${i}`, window_end: `end ${i}`, status: 'complete' });
			for (const [i, findings] of digests.entries()) {
				await insertRow(client, 'feedback_digests', { id: i, ...window(i) });
				for (const [j, evidence] of findings.entries()) {
					const finding = i * 10 + j;
					await insertRow(client, 'feedback_findings', { id: finding, digest_id: i, category: 'question', summary: 'words', supporter_count: 1 });
					for (let k = 0; k < evidence; k++) await insertRow(client, 'finding_evidence', { finding_id: finding, comment_id: 'comment', sanitized_excerpt: 'words' });
				}
			}
			expect(await rowsIn(client, 'feedback_digests')).toEqual(digests.map(() => expect.objectContaining({ comments_classified: 0, comments_failed: 0, pooled_count: 0 })));
			for (const row of await rowsIn(client, 'finding_evidence')) expect(row.has_abuse).toBe(0);

			const gone = pick % digests.length;
			for (const part of [{ window_start: 'other' }, { window_end: 'other' }, { channel_id: `${channel}+` }]) await insertRow(client, 'feedback_digests', { ...window(gone), ...part });
			await expect(insertRow(client, 'feedback_digests', window(gone))).rejects.toThrow(/UNIQUE/);
			await expect(insertRow(client, 'feedback_findings', { digest_id: 999, category: 'question', summary: 'words', supporter_count: 1 })).rejects.toThrow(/FOREIGN KEY/);
			await expect(insertRow(client, 'finding_evidence', { finding_id: 999, comment_id: 'comment', sanitized_excerpt: 'words' })).rejects.toThrow(/FOREIGN KEY/);

			await client.execute({ sql: 'DELETE FROM feedback_digests WHERE id = ?', args: [gone] });
			const left = digests.filter((_, i) => i !== gone);
			expect(await rowsIn(client, 'feedback_findings')).toHaveLength(left.flat().length);
			expect(await rowsIn(client, 'finding_evidence')).toHaveLength(left.flat().reduce((sum, n) => sum + n, 0));
			closeMigratedDbs();
		})
	);
});
