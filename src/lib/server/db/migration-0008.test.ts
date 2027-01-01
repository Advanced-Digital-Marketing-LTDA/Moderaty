import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';

import { closeMigratedDbs, insertRow, migrated, rowsIn, rowsOf } from './migrationTestUtils';

const MIGRATION = '0008_relax_comment_author_pii.sql';
const comments = await rowsOf(MIGRATION, 'comments');

afterEach(closeMigratedDbs);

test('every comment keeps all it had except who wrote it, and a new one needs no author but still needs the rest', async () => {
	await fc.assert(
		fc.asyncProperty(comments, fc.constantFrom('channel_id', 'text', 'published_at', 'status', 'decided_by'), async (stored, required) => {
			const client = await migrated(MIGRATION, { comments: stored });
			const kept = await rowsIn(client, 'comments');
			expect(kept).toHaveLength(stored.length);
			expect(kept).toEqual(expect.arrayContaining(stored.map((comment) => ({ ...comment, author_channel_id: null, author_name: null }))));

			const later = { id: 'later', channel_id: 'channel', text: 'words', published_at: 'today', status: 'pending', decided_by: 'none' };
			await expect(insertRow(client, 'comments', { ...later, [required]: null })).rejects.toThrow(/NOT NULL/);
			await insertRow(client, 'comments', later);
			closeMigratedDbs();
		})
	);
});
