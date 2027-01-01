import fc from 'fast-check';
import { expect, test } from 'vitest';
import '../src/lib/server/testarbitraries';
import { ABUSE_TERMS } from '../src/lib/server/feedbackLexicon.js';
import { FEEDBACK_CATEGORIES } from '../src/lib/server/feedbackPrompt.js';
import { concealEvidence, redactAbuse } from '../src/lib/server/feedbackSanitize.js';
import { FEEDBACK_CORPUS } from './feedback-corpus.mjs';
import { abuseLeaks, categoryMetrics, parseVerdict } from './feedback-eval.mjs';

const categoryArb = fc.constantFrom(...FEEDBACK_CATEGORIES);
const plainArb = fc.array(fc.constantFrom('audio', 'mic', 'video', 'louder', 'chapter', 'when', 'part'), { minLength: 2, maxLength: 6 }).map((words) => words.join(' '));
const insultArb = fc.constantFrom(...ABUSE_TERMS);

test('the labeled comments differ from each other and hold every kind of feedback in every language', () => {
	expect(new Set(FEEDBACK_CORPUS.map((entry) => entry.text)).size).toBe(FEEDBACK_CORPUS.length);
	const count = (lang, category, hasAbuse) => FEEDBACK_CORPUS.filter((entry) => entry.lang === lang && entry.expected.category === category && entry.expected.hasAbuse === hasAbuse).length;
	for (const lang of new Set(FEEDBACK_CORPUS.map((entry) => entry.lang))) {
		for (const category of FEEDBACK_CATEGORIES) expect(count(lang, category, false), `${lang} ${category}`).toBeGreaterThan(0);
		expect(count(lang, 'none', true), `${lang} abuse without feedback`).toBeGreaterThan(0);
	}
});

test('no labeled comment shows an insult once it is concealed', () => {
	for (const { text, expected } of FEEDBACK_CORPUS) expect(redactAbuse(concealEvidence(text, expected).text).redacted, text).toBe(0);
});

const verdictArb = fc.record({
	category: categoryArb,
	hasAbuse: fc.boolean(),
	claim: fc.tuple(fc.constantFrom('', ' ', '\n'), fc.stringMatching(/^[a-zé]([a-zé ]{0,76}[a-zé])?$/), fc.constantFrom('', ' ')).map((parts) => parts.join(''))
});

test('a verdict is read as sent, with its claim trimmed and dropped when there is no feedback', () => {
	fc.assert(
		fc.property(verdictArb, ({ category, hasAbuse, claim }) => {
			expect(parseVerdict(JSON.stringify({ category, hasAbuse, claim }))).toEqual({ category, hasAbuse, claim: category === 'none' ? '' : claim.trim() });
		})
	);
	fc.assert(
		fc.property(fc.boolean(), fc.stringMatching(/^ {0,3}$/), (hasAbuse, claim) => {
			expect(parseVerdict(JSON.stringify({ category: 'none', hasAbuse, claim })).claim).toBe('');
		})
	);
});

test('a verdict with one broken part is refused', () => {
	const feedbackArb = fc.constantFrom(...FEEDBACK_CATEGORIES.filter((category) => category !== 'none'));
	const notText = fc.constantFrom(undefined, null, 4, true, ['none'], {});
	const breakArb = fc.oneof(
		fc.oneof(notText, fc.stringMatching(/^[a-z]{1,8}$/).filter((text) => !FEEDBACK_CATEGORIES.includes(text))).map((category) => ({ category })),
		fc.constantFrom(undefined, null, 0, 1, 'true', 'yes').map((hasAbuse) => ({ hasAbuse })),
		notText.map((claim) => ({ claim })),
		fc.integer({ min: 81, max: 300 }).map((length) => ({ claim: 'x'.repeat(length) })),
		fc.tuple(feedbackArb, fc.stringMatching(/^\s{0,5}$/)).map(([category, claim]) => ({ category, claim }))
	);
	fc.assert(
		fc.property(verdictArb, breakArb, (verdict, broken) => {
			expect(() => parseVerdict(JSON.stringify({ ...verdict, ...broken }))).toThrow(TypeError);
		}),
		{ numRuns: 300 }
	);
	fc.assert(
		fc.property(fc.oneof(fc.constantFrom(undefined, null, 7, '', 'null', '[]', '"none"'), verdictArb, verdictArb.map((verdict) => JSON.stringify(verdict).slice(0, -1))), (content) => {
			expect(() => parseVerdict(content)).toThrow(TypeError);
		})
	);
});

test('a leak is reported for an insult left in the claim, and for a claim that masking empties', () => {
	fc.assert(
		fc.property(categoryArb, fc.boolean(), plainArb, plainArb, insultArb, fc.boolean(), (category, hasAbuse, plain, claim, insult, rudeComment) => {
			const comment = rudeComment ? `${plain}, ${insult}` : plain;
			const leaks = (left) => abuseLeaks(comment, { category, hasAbuse, claim: left });
			expect(leaks(claim)).toEqual([]);
			const shown = category === 'none' ? 0 : 1;
			expect(leaks(`${claim}, ${insult}`)).toHaveLength(shown);
			expect(leaks(insult)).toHaveLength(shown * 2);
			for (const leak of leaks(insult)) expect(leak).toContain(JSON.stringify(insult));
		})
	);
});

test('precision and recall follow the counts of each category, and are unknown without any', () => {
	fc.assert(
		fc.property(fc.array(fc.record({ expected: categoryArb, predicted: categoryArb }), { maxLength: 12 }), (pairs) => {
			const metrics = categoryMetrics(pairs);
			expect(Object.keys(metrics)).toEqual([...FEEDBACK_CATEGORIES]);
			const total = (field) => Object.values(metrics).reduce((sum, metric) => sum + metric[field], 0);
			expect([total('expected'), total('predicted'), total('tp')]).toEqual([pairs.length, pairs.length, pairs.filter((pair) => pair.expected === pair.predicted).length]);
			for (const [category, { tp, predicted, expected, precision, recall }] of Object.entries(metrics)) {
				expect(expected).toBe(pairs.filter((pair) => pair.expected === category).length);
				expect(predicted).toBe(pairs.filter((pair) => pair.predicted === category).length);
				expect(precision === null).toBe(predicted === 0);
				expect(recall === null).toBe(expected === 0);
				if (precision !== null) expect(precision * predicted).toBeCloseTo(tp);
				if (recall !== null) expect(recall * expected).toBeCloseTo(tp);
				// One more right answer never lowers either score of its category.
				const better = categoryMetrics([...pairs, { expected: category, predicted: category }])[category];
				expect(better.tp).toBe(tp + 1);
				expect(better.precision).toBeGreaterThanOrEqual(precision ?? 0);
				expect(better.recall).toBeGreaterThanOrEqual(recall ?? 0);
			}
		})
	);
});
