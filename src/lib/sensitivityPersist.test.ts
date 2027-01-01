import fc from 'fast-check';
import { expect, test } from 'vitest';
import { persistOutcome } from './sensitivityPersist';
import './server/testarbitraries';
import { TONE_LEVELS } from './toneLevels';

const levelArb = fc.constantFrom(...TONE_LEVELS);
const failedArb = fc.constantFrom('failure', 'error', 'redirect');
const PREFIX = 'Sensitivity could not be saved';

test('only a save that succeeded shows as applied; any other puts the switch back to what the server holds', () => {
	fc.assert(
		fc.property(levelArb, failedArb, fc.option(fc.record({ error: fc.anything() }), { nil: undefined }), (level, type, data) => {
			expect(persistOutcome({ type: 'success', data }, level)).toEqual({ kind: 'applied' });
			const outcome = persistOutcome({ type, data }, level);
			expect(outcome).toMatchObject({ kind: 'reverted', selected: level });
			expect(outcome.kind === 'reverted' && outcome.message.startsWith(PREFIX)).toBe(true);
		})
	);
});

test('the message says once that the save failed, with the reason the server gave when it gave one', () => {
	fc.assert(
		fc.property(levelArb, failedArb, fc.stringMatching(/^[a-z ]{1,40}$/), fc.boolean(), fc.constantFrom(undefined, '', null, 7, {}), (level, type, reason, prefixed, none) => {
			const message = (error: unknown) => {
				const outcome = persistOutcome({ type, data: { error } }, level);
				return outcome.kind === 'reverted' ? outcome.message : '';
			};
			const given = prefixed ? `${PREFIX} — ${reason}` : reason;
			expect(message(given).endsWith(given)).toBe(true);
			expect(message(given).split(PREFIX)).toHaveLength(2);
			// With no reason, it still tells the owner what to do next.
			expect(message(none)).toMatch(/try again/);
			expect(message(none)).toBe(message(undefined));
		})
	);
});
