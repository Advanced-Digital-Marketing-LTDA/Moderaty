import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';

const env = vi.hoisted(() => ({ OPENAI_API_KEY: 'deployment-key' }) as Record<string, string | undefined>);
vi.mock('$env/dynamic/private', () => ({ env }));

import { clusterClaims, clusterClassifiedClaims } from './feedbackCluster';
import * as feedbackGroup from './feedbackGroup';
import { FEEDBACK_CLUSTER_PROMPT } from './feedbackPrompt.js';
import * as http from './http';
import { DeadlineExceededError, HttpTransportError } from './http';
import { chatReply, expectChatRequest, readChat, stubChat } from './testopenai';
import './testarbitraries';

const KEY = 'sk-org';
const CATEGORIES = ['question', 'criticism', 'correction', 'request'] as const;
type Row = { category: (typeof CATEGORIES)[number] | 'none'; claim: string };
const themesReply = (themes: unknown) => chatReply(JSON.stringify({ themes }));
const original = ({ claim }: Row) => ({ claim, groupingSource: 'original' });

beforeEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	return () => {
		delete env.OPENAI_FEEDBACK_MODEL;
		delete env.OPENAI_FEEDBACK_CLUSTER_MODEL;
	};
});

/** Claim wordings and what they say: equal meanings group together, and an empty one says nothing. */
const MEANING: Record<string, string> = {
	'audio too low': 'low', 'Audio too low!': 'low', 'audio too high': 'high', 'when is part 2': 'part', '...': '', '!!!': '', 'fuck this shit': '',
	Sound: 'sound', 'sound?': 'sound', 'Release dates': 'dates', 'fucking shit': '', [`${'x'.repeat(200)}`]: 'long'
};
const rowArb = fc.record({ category: fc.constantFrom('question' as const, 'question' as const, 'request' as const), claim: fc.constantFrom('audio too low', 'Audio too low!', 'audio too high', 'when is part 2', '...', '!!!', 'fuck this shit') });
const memberArb = fc.oneof({ weight: 12, arbitrary: fc.nat({ max: 5 }) }, { weight: 1, arbitrary: fc.constantFrom<unknown>(-1, 99, 0.5, null, true, '1') });
const themeArb = fc.oneof(
	{ weight: 8, arbitrary: fc.record({ claim: fc.constantFrom<unknown>('Sound', 'sound?', 'Release dates', '...', 'fucking shit', 'x'.repeat(200)), members: fc.array(memberArb, { minLength: 1, maxLength: 4 }) }) },
	{ weight: 1, arbitrary: fc.constantFrom<unknown>(null, 7, [], {}, { claim: 'Sound' }, { members: [0] }, { claim: null, members: [0] }, { claim: '   ', members: [0] }, { claim: 'x'.repeat(201), members: [0] }, { claim: 'Sound', members: [] }, { claim: 'Sound', members: '01' }) }
);
const labelArb = fc.constantFrom('Sound', 'sound?', 'Release dates', '...', 'x'.repeat(200));
/** A tidy reply: every claim in exactly one theme of its own category. */
const tidyThemes = (rows: Row[]) =>
	fc.tuple(fc.array(fc.nat({ max: 2 }), { minLength: rows.length, maxLength: rows.length }), fc.uniqueArray(labelArb, { minLength: 3, maxLength: 3 })).map(([slots, labels]) => {
		const groups = Object.groupBy(rows.keys(), (index) => `${rows[index].category}${slots[index]}`);
		return Object.values(groups).map((members) => ({ claim: labels[slots[members![0]]], members }));
	});
const replyArb = fc.array(rowArb, { minLength: 2, maxLength: 6 }).chain((rows) => fc.tuple(fc.constant(rows), fc.oneof(tidyThemes(rows), fc.array(themeArb, { maxLength: 5 }))));

/** What the merge rules promise for a reply, worked out one rule at a time. */
function promised(rows: Row[], reply: unknown[]) {
	const problems = new Set<string>();
	const themes = reply.map((value) => {
		const theme = value as { claim: string; members: unknown[] } | null;
		if (typeof theme?.claim !== 'string' || !theme.claim.trim() || theme.claim.length > 200 || !Array.isArray(theme.members) || !theme.members.length) return void problems.add('malformed');
		const known = theme.members.filter((member): member is number => rows.keys().some((index) => index === member));
		const members = [...new Set(known)];
		if (known.length < theme.members.length) problems.add('unknown member');
		if (members.length < known.length) problems.add('repeated member');
		const mixed = new Set(members.map((member) => rows[member].category)).size > 1;
		// A label that says nothing cannot stand for claims that do.
		if (mixed || (MEANING[theme.claim] === '' && members.some((member) => MEANING[rows[member].claim] !== ''))) return void problems.add('unusable');
		return { claim: theme.claim, members };
	});
	const themeOf = rows.map((_, index) => {
		const owners = [...themes.keys()].filter((theme) => themes[theme]?.members.includes(index));
		if (owners.length > 1) problems.add('two themes');
		if (owners.length !== 1) problems.add('unassigned');
		return owners.length === 1 ? owners[0] : null;
	});
	// Rows belong together when they share a theme or make the same claim, directly or through others.
	const linked = (a: number, b: number) => themeOf[a] === themeOf[b] || (rows[a].category === rows[b].category && MEANING[rows[a].claim] !== '' && MEANING[rows[a].claim] === MEANING[rows[b].claim]);
	const clusterOf = (start: number) => {
		const cluster = new Set([start]);
		for (const member of cluster) for (const other of rows.keys()) if (themeOf[other] !== null && linked(member, other)) cluster.add(other);
		return Math.min(...cluster);
	};
	const labels = rows.map((row, index) => (themeOf[index] === null ? null : { row, lead: clusterOf(index) })).map((entry) => entry && { ...entry, claim: themes[themeOf[entry.lead]!]!.claim });
	const assignments = rows.map((row, index) => {
		const label = labels[index];
		if (!label) return original(row);
		// Two separate clusters with one label would read as a recurrence nobody reported.
		const clash = MEANING[label.claim] !== '' && labels.some((other) => other && other.lead !== label.lead && other.row.category === row.category && MEANING[other.claim] === MEANING[label.claim]);
		if (clash) problems.add('label clash');
		return clash ? original(row) : { claim: label.claim, groupingSource: 'theme' };
	});
	return { assignments, problems };
}

test('usable themes relabel their claims, equal claims never split, distinct ones never merge, and the rest keep their wording', async () => {
	await fc.assert(
		fc.asyncProperty(replyArb, async ([rows, themes]) => {
			const warn = vi.mocked(console.warn).mockClear();
			stubChat(() => themesReply(themes));
			const { assignments, problems } = promised(rows, themes);

			expect(await clusterClaims(rows, undefined, KEY)).toEqual({ assignments, degraded: problems.size > 0 });

			expect(warn).toHaveBeenCalledTimes(problems.size > 0 ? 1 : 0);
			if (problems.size !== 0) {
				const [message, details] = warn.mock.calls[0];
				expect(message).toMatch(/\w/);
				expect(details).toEqual({ category: rows[0].category, reasons: expect.any(Array), fallbackComments: assignments.filter(({ groupingSource }) => groupingSource === 'original').length, inputComments: rows.length });
				expect(new Set(details.reasons).size).toBe(problems.size);
				for (const reason of details.reasons) expect(reason).toMatch(/^[a-z]+(-[a-z]+)*$/);
			}
		}),
		{ numRuns: 1500 }
	);
});

const twoRows: Row[] = [{ category: 'question', claim: 'audio too low' }, { category: 'question', claim: 'when is part 2' }];

test('a provider failure or unreadable reply keeps every original claim and says so', async () => {
	const badReplyArb = fc.oneof(
		fc.constantFrom<unknown>(null, 7, {}, { choices: null }, { choices: {} }, { choices: [] }, { choices: [null] }, { choices: [7] }, { choices: [{}] }, { choices: [{ message: null }] }, { choices: [{ message: 7 }] }, { choices: [{ message: {} }] }).map((body) => () => new Response(JSON.stringify(body))),
		fc.constantFrom<unknown>('not json', 'null', '{}', '{"themes":{}}', 7, null).map((content) => () => chatReply(content)),
		fc.constantFrom(400, 401, 403, 404).map((status) => () => new Response('denied', { status })),
		fc.constant(() => new Response('<html>'))
	);
	await fc.assert(
		fc.asyncProperty(badReplyArb, async (reply) => {
			const warn = vi.mocked(console.warn).mockClear();
			stubChat(reply);
			expect(await clusterClaims(twoRows, undefined, KEY)).toEqual({ assignments: twoRows.map(original), degraded: true });
			expect(warn.mock.calls).toEqual([[expect.stringMatching(/\w/), { category: 'question', reasons: [expect.stringMatching(/feedback clustering/)], fallbackComments: 2, inputComments: 2 }]]);
		})
	);
	vi.spyOn(http, 'fetchWithRetry').mockRejectedValue(new HttpTransportError('connection reset'));
	expect(await clusterClaims(twoRows, undefined, KEY)).toEqual({ assignments: twoRows.map(original), degraded: true });
	expect(console.warn).toHaveBeenLastCalledWith(expect.stringMatching(/\w/), { category: 'question', reasons: [expect.stringContaining('connection reset')], fallbackComments: 2, inputComments: 2 });
});

test('running out of time, a missing key and internal faults are errors, never quiet recovery', async () => {
	const fail = (cause: Error) => () => {
		throw cause;
	};
	const messageArb = fc.string({ minLength: 1 });
	const faultArb = fc.oneof(
		fc.integer({ min: 1, max: 1_000_000_000 }).map((ago) => ({ kind: 'past' as const, ago })),
		fc.constantFrom(undefined, '').map((key) => ({ kind: 'key' as const, key })),
		// The reply, or its failure, lands after the deadline.
		fc.constantFrom('reply' as const, 'transport' as const, 'deadline' as const).map((kind) => ({ kind })),
		fc.tuple(fc.constantFrom(ReferenceError, TypeError), messageArb).map(([Kind, message]) => ({ kind: 'internal' as const, cause: new Kind(message) })),
		messageArb.map((message) => ({ kind: 'grouping' as const, cause: new Error(message) }))
	);
	await fc.assert(
		fc.asyncProperty(faultArb, async (fault) => {
			vi.restoreAllMocks();
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const fetch = stubChat(() => themesReply([{ claim: 'Sound', members: [0, 1] }]));
			const deadline = Date.now() + 60_000;
			const during = (jsonResponse: () => Promise<unknown>) => vi.spyOn(http, 'jsonResponse').mockImplementationOnce(jsonResponse);
			const late = (outcome: () => unknown) =>
				during(async () => {
					vi.spyOn(Date, 'now').mockReturnValue(deadline);
					return outcome();
				});
			if (fault.kind === 'past') {
				await expect(clusterClaims(twoRows, Date.now() - fault.ago, KEY)).rejects.toBeInstanceOf(DeadlineExceededError);
				expect(fetch).not.toHaveBeenCalled();
			} else if (fault.kind === 'key') {
				await expect(clusterClaims(twoRows, undefined, fault.key)).rejects.toThrow('OPENAI_API_KEY is required');
				expect(fetch).not.toHaveBeenCalled();
			} else if (fault.kind === 'internal') {
				during(async () => fail(fault.cause)());
				await expect(clusterClaims(twoRows, deadline, KEY)).rejects.toBe(fault.cause);
			} else if (fault.kind === 'grouping') {
				vi.spyOn(feedbackGroup, 'normalizeClaimKey').mockImplementation(fail(fault.cause));
				await expect(clusterClaims(twoRows, undefined, KEY)).rejects.toBe(fault.cause);
			} else {
				if (fault.kind === 'reply') late(() => ({ choices: [{ message: { content: '{"themes":[]}' } }] }));
				else if (fault.kind === 'transport') late(fail(new HttpTransportError('reset')));
				else during(async () => fail(new DeadlineExceededError())());
				await expect(clusterClaims(twoRows, deadline, KEY)).rejects.toBeInstanceOf(DeadlineExceededError);
			}
			expect(warn).not.toHaveBeenCalled();
		})
	);
});

test('claims reach the model only inside a fresh data marker, on the configured model and the caller\'s key', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.record({ category: fc.constant('question' as const), claim: fc.string() }), { minLength: 2, maxLength: 5 }), fc.constantFrom(undefined, 'gpt-4.1-nano'), fc.constantFrom(undefined, 'gpt-5-mini'), async (rows, clusterModel, feedbackModel) => {
			env.OPENAI_FEEDBACK_CLUSTER_MODEL = clusterModel;
			env.OPENAI_FEEDBACK_MODEL = feedbackModel;
			const fetch = stubChat(() => themesReply([]));
			await clusterClaims(rows, undefined, KEY);
			await clusterClaims(rows, undefined, KEY);
			const [first, second] = fetch.mock.calls.map((call) => {
				expectChatRequest(call, KEY, clusterModel ?? feedbackModel ?? 'gpt-6-luna');
				return readChat(call[1]);
			});
			expect(JSON.parse(first.payload)).toEqual(rows.map((row, i) => ({ i, ...row })));
			expect(first.system.startsWith(FEEDBACK_CLUSTER_PROMPT)).toBe(true);
			expect(first.tag).not.toBe(second.tag);
		}),
		{ numRuns: 100 }
	);
});

test('fewer than two claims have nothing to merge, so nothing is sent', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(rowArb, { maxLength: 1 }), async (rows) => {
			const fetch = stubChat(() => themesReply([]));
			expect(await clusterClaims(rows)).toEqual({ assignments: rows.map(original), degraded: false });
			expect(fetch).not.toHaveBeenCalled();
		})
	);
});

test('each enabled category that can reach the threshold is merged alone, and one failing never affects another', async () => {
	const batchArb = fc.array(fc.constantFrom(...CATEGORIES, 'none' as const), { maxLength: 10 }).map((categories) => categories.map((category, index) => ({ commentId: `c${index}`, category, claim: `claim ${index}` })));
	await fc.assert(
		fc.asyncProperty(batchArb, fc.subarray([...CATEGORIES]), fc.integer({ min: 1, max: 4 }), fc.subarray([...CATEGORIES]), async (batch, enabled, threshold, failing) => {
			const fetch = stubChat((init) => {
				const items = JSON.parse(readChat(init).payload) as Array<{ i: number; category: (typeof CATEGORIES)[number] }>;
				return failing.includes(items[0].category) ? chatReply('not json') : themesReply([{ claim: `merged ${items[0].category}`, members: items.map(({ i }) => i) }]);
			});
			const rowsOf = (category: string) => batch.filter((row) => row.category === category);
			const eligible = enabled.filter((category) => rowsOf(category).length >= threshold);
			const alone = enabled.flatMap(rowsOf).length < 2;
			const sent = eligible.filter((category) => rowsOf(category).length > 1);

			const result = await clusterClassifiedClaims(batch, enabled, threshold, undefined, KEY);

			expect(result.classified).toEqual(
				batch.map((row) => {
					if (alone || !(eligible as string[]).includes(row.category)) return row;
					const merged = (sent as string[]).includes(row.category) && !(failing as string[]).includes(row.category);
					return { ...row, ...(merged ? { claim: `merged ${row.category}`, groupingSource: 'theme' } : { groupingSource: 'original' }) };
				})
			);
			expect(result.clusteringDegraded).toBe(sent.some((category) => failing.includes(category)));
			const payloads = fetch.mock.calls.map(([, init]) => JSON.parse(readChat(init).payload) as unknown);
			expect(payloads).toHaveLength(sent.length);
			expect(payloads).toEqual(expect.arrayContaining(sent.map((category) => rowsOf(category).map(({ claim }, i) => ({ i, category, claim })))));
		})
	);
});

test('a batch merge passes on the deadline and refuses to run without a key', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 1_000_000_000 }), fc.constantFrom(...CATEGORIES), fc.constantFrom(undefined, ''), async (ago, category, key) => {
			stubChat(() => themesReply([]));
			const rows = twoRows.map((row) => ({ ...row, category }));
			await expect(clusterClassifiedClaims(rows, [category], 2, Date.now() - ago, KEY)).rejects.toBeInstanceOf(DeadlineExceededError);
			await expect(clusterClassifiedClaims(rows, [category], 2, undefined, key)).rejects.toThrow('OPENAI_API_KEY is required');
		})
	);
});
