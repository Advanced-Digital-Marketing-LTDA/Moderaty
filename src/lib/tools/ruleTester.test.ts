import { expect, test } from 'vitest';
import { testRules } from './ruleTester';
import { MAX_COMMENTS, MAX_COMMENT_LENGTH, MAX_RULES, type RuleDraft } from './ruleTesterContract';

const rule = (type: string, pattern: string, action: string): RuleDraft => ({ type, pattern, action });
const comment = (text: string, authorChannelId = '') => ({ text, authorChannelId });

test('reports the matching rule and its action for each comment, in the order given', () => {
	const run = testRules(
		[rule('keyword', 'crypto', 'delete'), rule('regex', 'sub\\s*4\\s*sub', 'hold'), rule('user', 'UC-troll', 'ban')],
		[comment('SUB 4 sub anyone?'), comment('Great video'), comment('free CRYPTO here'), comment('hello', 'UC-troll')]
	);
	expect(run).toEqual({
		ok: true,
		results: [
			{ text: 'SUB 4 sub anyone?', match: { ruleNumber: 2, type: 'regex', pattern: 'sub\\s*4\\s*sub', action: 'hold' } },
			{ text: 'Great video', match: null },
			{ text: 'free CRYPTO here', match: { ruleNumber: 1, type: 'keyword', pattern: 'crypto', action: 'delete' } },
			{ text: 'hello', match: { ruleNumber: 3, type: 'user', pattern: 'UC-troll', action: 'ban' } }
		]
	});
});

test('the longest matching pattern wins, whatever order the rules were added in', () => {
	const short = rule('keyword', 'free', 'hold');
	const long = rule('keyword', 'free money', 'reject');
	for (const [rules, ruleNumber] of [[[short, long], 2], [[long, short], 1]] as const) {
		const run = testRules([...rules], [comment('get free money now')]);
		expect(run.ok && run.results[0].match).toMatchObject({ ruleNumber, action: 'reject' });
	}
});

test('trims a pattern the way the Rules tab does before saving it', () => {
	const run = testRules([rule('keyword', '  spam ', 'hold')], [comment('spam')]);
	expect(run.ok && run.results[0].match).toMatchObject({ pattern: 'spam' });
});

test('names every rule the engine refuses and tests nothing', () => {
	const run = testRules(
		[rule('regex', '(', 'hold'), rule('keyword', 'fine', 'hold'), rule('regex', '(a+)+$', 'hold'), rule('keyword', '   ', 'hold')],
		[comment('fine')]
	);
	expect(run.ok).toBe(false);
	const errors = run.ok ? [] : run.errors;
	expect(errors).toHaveLength(3);
	expect(errors[0]).toMatch(/rule #1 has an invalid regex/);
	expect(errors[1]).toMatch(/rule #3 has an unsafe regex/);
	expect(errors[2]).toMatch(/rule #4 has an empty pattern/);
});

test('ignores blank comment rows but asks for at least one comment and one rule', () => {
	const rules = [rule('keyword', 'spam', 'hold')];
	const run = testRules(rules, [comment('  '), comment('spam'), comment('')]);
	expect(run.ok && run.results.map((result) => result.text)).toEqual(['spam']);
	expect(testRules(rules, [comment(' ')])).toEqual({ ok: false, errors: ['Add at least one sample comment.'] });
	expect(testRules([], [comment('spam')])).toEqual({ ok: false, errors: ['Add at least one rule.'] });
});

test('accepts input at each limit and refuses input past it', () => {
	const rules = (count: number) => Array.from({ length: count }, () => rule('keyword', 'spam', 'hold'));
	const comments = (count: number) => Array.from({ length: count }, () => comment('spam'));
	expect(testRules(rules(MAX_RULES), comments(MAX_COMMENTS)).ok).toBe(true);
	expect(testRules(rules(MAX_RULES + 1), comments(1)).ok).toBe(false);
	expect(testRules(rules(1), comments(MAX_COMMENTS + 1)).ok).toBe(false);
	expect(testRules(rules(1), [comment('a'.repeat(MAX_COMMENT_LENGTH))]).ok).toBe(true);
	expect(testRules(rules(1), [comment('a'.repeat(MAX_COMMENT_LENGTH + 1))]).ok).toBe(false);
});
