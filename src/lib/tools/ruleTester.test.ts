import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { testRules } from './ruleTester';
import { MAX_COMMENTS, MAX_COMMENT_LENGTH, MAX_RULES, type RuleDraft } from './ruleTesterContract';

const padding = fc.constantFrom('', ' ', '  ');
const anyCase = (word: string) => fc.constantFrom(word, word.toUpperCase(), word[0].toUpperCase() + word.slice(1));
// Few words and channels, so comments often match more than one rule.
const WORDS = ['free', 'free money', 'money', 'sub', 'sub 4 sub', 'bet'];
const CHANNELS = ['UC-a', 'UC-b', 'UC-c'];
const action = fc.constantFrom('hold', 'reject', 'delete', 'ban');
const padded = (value: fc.Arbitrary<string>) => fc.tuple(padding, value, padding).map((p) => p.join(''));
const word = fc.constantFrom(...WORDS).chain(anyCase);
// Regex forms that `catches` can restate with plain string methods.
const regexPattern = fc.oneof(
	word.map((one) => `^${one}`),
	word.map((one) => `${one}$`),
	fc.tuple(word, word).map((both) => both.join('|'))
);
const draft: fc.Arbitrary<RuleDraft> = fc.oneof(
	fc.record({ type: fc.constant('keyword'), pattern: padded(word), action }),
	fc.record({ type: fc.constant('user'), pattern: padded(fc.constantFrom(...CHANNELS)), action }),
	fc.record({ type: fc.constant('regex'), pattern: padded(regexPattern), action })
);
const sample = fc.record({
	text: fc.oneof(
		fc.array(fc.constantFrom(...WORDS, 'hi', 'great video').chain(anyCase), { minLength: 1, maxLength: 4 }).map((words) => words.join(' ')),
		fc.constantFrom('', '  ')
	),
	authorChannelId: fc.tuple(padding, fc.constantFrom(...CHANNELS, 'UC-z', ''), padding).map((p) => p.join(''))
});
const drafts = fc.array(draft, { minLength: 1, maxLength: MAX_RULES });
const samples = fc.array(sample, { minLength: 1, maxLength: 8 }).filter((list) => list.some((one) => one.text.trim() !== ''));

/** Whether a rule, as the Rules tab saves it, catches this comment. */
const catches = (rule: RuleDraft, text: string, author: string) => {
	const pattern = rule.pattern.trim();
	if (rule.type === 'user') return author.trim() === pattern;
	const comment = text.toLowerCase();
	const wanted = pattern.toLowerCase();
	if (rule.type === 'keyword') return comment.includes(wanted);
	if (wanted.startsWith('^')) return comment.startsWith(wanted.slice(1));
	if (wanted.endsWith('$')) return comment.endsWith(wanted.slice(0, -1));
	return wanted.split('|').some((part) => comment.includes(part));
};

test('each non-blank comment, in order, is decided by the longest rule that catches it, the first added on a tie', () => {
	fc.assert(
		fc.property(drafts, samples, (rules, comments) => {
			const run = testRules(rules, comments);
			const shown = comments.filter((one) => one.text.trim() !== '');
			expect(run.ok).toBe(true);
			if (!run.ok) throw new Error(run.errors.join('; '));
			expect(run.results.map((result) => result.text)).toEqual(shown.map((one) => one.text));
			for (const [index, { text, authorChannelId }] of shown.entries()) {
				const caught = rules.map((rule, i) => ({ rule, ruleNumber: i + 1, pattern: rule.pattern.trim() })).filter(({ rule }) => catches(rule, text, authorChannelId));
				const longest = Math.max(...caught.map((one) => one.pattern.length));
				const winner = caught.find((one) => one.pattern.length === longest);
				expect(run.results[index].match).toEqual(
					winner ? { ruleNumber: winner.ruleNumber, type: winner.rule.type, pattern: winner.pattern, action: winner.rule.action } : null
				);
			}
		}),
		{ numRuns: 500 }
	);
});

const refused: fc.Arbitrary<RuleDraft> = fc.constantFrom(
	{ type: 'regex', pattern: '(', action: 'hold' },
	{ type: 'regex', pattern: '(a+)+$', action: 'hold' },
	{ type: 'keyword', pattern: '   ', action: 'hold' },
	{ type: 'words', pattern: 'spam', action: 'hold' },
	{ type: 'keyword', pattern: 'spam', action: 'approve' }
);
const good = fc.oneof(draft, fc.constant({ type: 'regex', pattern: 'sub\\s*4\\s*sub', action: 'hold' }));

/** Why the engine refuses this rule, or undefined when it saves it. */
const refusal = (rule: RuleDraft) => {
	if (rule.type === 'words') return 'an unsupported type';
	if (rule.action === 'approve') return 'an unsupported action';
	return new Map([['(', 'an invalid regex'], ['(a+)+$', 'an unsafe regex'], ['   ', 'an empty pattern']]).get(rule.pattern);
};

test('every rule the engine refuses is named by its row, and then nothing is tested', () => {
	const mixed = fc
		.tuple(fc.array(good, { maxLength: 5 }), fc.array(fc.tuple(refused, fc.nat(9)), { minLength: 1, maxLength: 4 }))
		.map(([rules, bad]) => bad.reduce((list, [rule, at]) => list.toSpliced(at % (list.length + 1), 0, rule), rules as RuleDraft[]));
	fc.assert(
		fc.property(mixed, samples, (rules, comments) => {
			const run = testRules(rules, comments);
			const rows = rules.flatMap((rule, i) => (refusal(rule) ? [`rule #${i + 1} has ${refusal(rule)}`] : []));
			expect(run).toEqual({ ok: false, errors: rows.map((row) => expect.stringContaining(row)) });
		}),
		{ numRuns: 100 }
	);
});

test('rules and comments are tested only within the limits', () => {
	const around = (max: number) => fc.oneof(fc.nat(max + 3), fc.constantFrom(0, 1, max, max + 1));
	const length = fc.constantFrom(1, MAX_COMMENT_LENGTH - 1, MAX_COMMENT_LENGTH, MAX_COMMENT_LENGTH + 1);
	fc.assert(
		fc.property(around(MAX_RULES), around(MAX_COMMENTS), length, fc.nat(MAX_COMMENTS), (ruleCount, commentCount, longest, blanks) => {
			const rules = Array.from({ length: ruleCount }, () => ({ type: 'keyword', pattern: 'spam', action: 'hold' }));
			const comments = [
				...Array.from({ length: commentCount }, (_, i) => ({ text: 'a'.repeat(i === 0 ? longest : 1), authorChannelId: '' })),
				...Array.from({ length: blanks }, () => ({ text: '  ', authorChannelId: '' }))
			];
			const fits = ruleCount >= 1 && ruleCount <= MAX_RULES && commentCount >= 1 && commentCount <= MAX_COMMENTS && longest <= MAX_COMMENT_LENGTH;
			const run = testRules(rules, comments);
			expect(run.ok).toBe(fits);
			if (!run.ok) expect(run.errors).toEqual([expect.stringMatching(/\S/)]);
		})
	);
});
