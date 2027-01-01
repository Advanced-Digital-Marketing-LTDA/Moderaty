import fc from 'fast-check';
import { expect, test } from 'vitest';
import { applyReconciliationTransaction } from './reconcile-transaction.mjs';

const wordArb = fc.stringMatching(/^[a-z0-9]{1,12}$/);
const changesArb = fc.uniqueArray(fc.nat(), { minLength: 1, maxLength: 5 }).chain((rowids) => fc.tuple(...rowids.map((rowid) => fc.record({ rowid: fc.constant(rowid), tag: fc.constant(`step_${rowid}`), journalHash: wordArb.map((word) => `new-${word}`) }))));

/** A database table with one open transaction; a fault can hit one row, the commit or the rollback. */
function table(changes, { fault, at, commitFails, rollbackFails } = {}) {
	const stored = new Map(changes.map(({ rowid }) => [rowid, 'old']));
	let open = new Map(stored);
	return {
		stored,
		async execute({ sql, args }) {
			const rowid = args[args.length - 1];
			const hit = rowid === at;
			if (/^UPDATE __drizzle_migrations SET hash = \? WHERE rowid = \?$/.test(sql)) {
				if (hit && fault === 'throws') throw new Error('update failure');
				if (hit && fault === 'misses') return { rowsAffected: 0, rows: [] };
				if (!(hit && fault === 'forgets')) open.set(rowid, args[0]);
				return { rowsAffected: 1, rows: [] };
			}
			if (!/^SELECT hash FROM __drizzle_migrations WHERE rowid = \?$/.test(sql)) throw new Error(`unexpected SQL: ${sql}`);
			return { rowsAffected: 0, rows: hit && fault === 'vanishes' ? [] : [{ hash: open.get(rowid) }] };
		},
		async commit() {
			if (commitFails) throw new Error('commit failure');
			for (const [rowid, hash] of open) stored.set(rowid, hash);
			open = null;
		},
		async rollback() {
			if (rollbackFails) throw new Error('rollback failure');
			open = null;
		},
		get ended() { return open === null; }
	};
}

const FAULTS = ['throws', 'misses', 'forgets', 'vanishes'];

test('every change is stored, and only once all of them are in place', async () => {
	await fc.assert(
		fc.asyncProperty(changesArb, async (changes) => {
			const tx = table(changes);
			await applyReconciliationTransaction(tx, changes);
			expect(tx.ended).toBe(true);
			expect([...tx.stored]).toEqual(changes.map(({ rowid, journalHash }) => [rowid, journalHash]));
		})
	);
});

test('any fault on any row, or at the commit, stores nothing and is passed on with its cause', async () => {
	await fc.assert(
		fc.asyncProperty(changesArb, fc.nat(), fc.constantFrom(...FAULTS, 'commit'), fc.boolean(), async (changes, pick, fault, rollbackFails) => {
			const { rowid, tag } = changes[pick % changes.length];
			const tx = table(changes, fault === 'commit' ? { commitFails: true, rollbackFails } : { fault, at: rowid, rollbackFails });
			const error = await applyReconciliationTransaction(tx, changes).then(() => null, (thrown) => thrown);
			expect(error).toBeInstanceOf(Error);
			expect(new Set(tx.stored.values())).toEqual(new Set(['old']));
			const cause = { throws: 'update failure', commit: 'commit failure' }[fault] ?? tag;
			expect(error.message).toContain(cause);
			expect(error.cause).toBeInstanceOf(Error);
			// Nobody knows what a failed rollback left behind, so it must not read as a clean one.
			expect(/UNKNOWN/.test(error.message)).toBe(rollbackFails);
			expect(/was rolled back/.test(error.message)).toBe(!rollbackFails);
			if (rollbackFails) expect(error.message).toMatch(/rollback failure.*Read back/);
			else expect(tx.ended).toBe(true);
		})
	);
});
