import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { FINAL_COUNTS, INITIAL_COUNTS, SCRIPT, applyArrival, applyVerdict, initialQueueState, type Verdict } from './queue-script';

const counts = fc.record({ incoming: fc.nat(), actioned: fc.nat(), yours: fc.nat() });
const verdict = fc.constantFrom<Verdict>('APPROVED', 'HELD', 'DELETED', 'BANNED', 'REJECTED');

test('an arrival adds one incoming comment; any verdict adds one handled, and only a held one adds to the creator’s pile', () => {
	fc.assert(
		fc.property(counts, verdict, (before, given) => {
			const original = { ...before };
			expect(applyArrival(before)).toStrictEqual({ ...original, incoming: original.incoming + 1 });
			expect(applyVerdict(before, given)).toStrictEqual({
				incoming: original.incoming,
				actioned: original.actioned + 1,
				yours: original.yours + (given === 'HELD' ? 1 : 0)
			});
			expect(before).toEqual(original);
		})
	);
});

test('the state shown without JavaScript is where the animation ends: the last comments settled, counters final', () => {
	// Every visit starts from the same state, however often it was drawn or changed before.
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 5 }), (visits) => {
			for (let visit = 0; visit < visits; visit++) {
				expect(SCRIPT.reduce((sum, item) => applyVerdict(applyArrival(sum), item.verdict), INITIAL_COUNTS)).toEqual(FINAL_COUNTS);
				const { rows, counts: shown } = initialQueueState();
				expect(shown).toEqual(FINAL_COUNTS);
				// The live panel holds four comments.
				expect(rows.map((row) => row.item)).toEqual(SCRIPT.slice(-4));
				expect(rows.every((row) => row.state === 'settled')).toBe(true);
				expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
				rows.length = 0;
			}
		})
	);
});
