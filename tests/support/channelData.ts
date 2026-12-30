// Generated data for the channel shell and overview pages.
import * as fc from 'fast-check';

export const NOW = '2026-11-07T12:00:00.000Z';

export const word = fc.stringMatching(/^[a-z]{3,8}$/);
export const phrase = fc.array(word, { minLength: 1, maxLength: 4 }).map((words) => words.join(' '));
export const past = fc.integer({ min: 1, max: 1000 }).map((hours) => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString());
export const role = fc.constantFrom('owner', 'admin', 'member');
const flag = fc.constantFrom<number>(0, 1);

export const channel = fc.record({
	id: fc.stringMatching(/^UC[A-Za-z0-9]{10}$/),
	title: phrase.map((text) => `The ${text} show`),
	lastRunAt: fc.option(past),
	lastRunStatus: fc.constantFrom('success', 'failed', null),
	lastRunError: fc.constantFrom('quota', 'auth', null),
	lastSuccessAt: fc.option(past),
	toneLevel: fc.constantFrom(1, 2),
	protectLgbtqia: flag,
	protectWomen: flag,
	active: flag,
	scanning: fc.boolean(),
	moderationDryRunUsed: fc.boolean(),
	dryRunScanning: fc.boolean(),
	connectedAt: past,
	moderateRepliesSince: fc.option(past),
	replySweepBoundary: fc.option(past),
	replySweepLastAt: fc.option(past),
	replySweepShortfall: fc.option(fc.nat(9))
});
export type Channel = typeof channel extends fc.Arbitrary<infer T> ? T : never;

export const pageData = (ch: Channel, orgRole: string) => ({ ch: { ...ch }, pending: 0, banned: 0, tab: 'overview', maintenance: false, orgRole, replyPause: null, dryRunDeployment: false });
