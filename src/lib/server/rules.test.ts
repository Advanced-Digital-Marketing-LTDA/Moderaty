import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import './testarbitraries';
import { matchPreparedRule, matchRule, prepareRules, validateRule, type RuleRow } from './rules';

// recheck is the real one unless a test makes it fail.
const recheck = vi.hoisted(() => ({ failure: null as unknown }));
vi.mock('recheck', async (importOriginal) => {
	const real = await importOriginal<typeof import('recheck')>();
	return {
		checkSync: vi.fn((...args: Parameters<typeof real.checkSync>) => {
			if (recheck.failure) throw recheck.failure;
			return real.checkSync(...args);
		})
	};
});

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));

const rule = (pattern: string, type = 'regex', id = 7, action = 'hold'): RuleRow => ({ id, type, pattern, action });
const verdict = (pattern: string) => {
	try {
		validateRule(rule(pattern));
		return 'accepted';
	} catch (error) {
		return (error as Error).message;
	}
};
const UNSAFE = 'rule #7 has an unsafe regex';

// Alternatives whose pipes and parentheses must not be read as top-level ones.
const atomArb = fc.constantFrom('a', 'b', 'aX', 'aY', '\\|a', '\\\\', '[|]', '[(]', '[)]', '[a|b]x', '(c|d)x', '((c)|d)', '\\d', '\\d<', '[\\1]', '.');
const prefixArb = fc.oneof(fc.constantFrom('', '?:', '?=', '?!'), fc.constantFrom('n', '_a', '$a', 'é').map((name) => `?<${name}>`));

test('a group is rejected exactly when two of its top-level alternatives are identical', () => {
	const alternativeArb = fc.array(atomArb, { minLength: 1, maxLength: 2 }).map((atoms) => atoms.join(''));
	fc.assert(
		fc.property(fc.array(alternativeArb, { minLength: 1, maxLength: 4 }), prefixArb, fc.constantFrom('', '[a]', 'x'), (alternatives, prefix, lead) => {
			const repeated = new Set(alternatives).size < alternatives.length;
			expect(verdict(`${lead}(${prefix}${alternatives.join('|')})`)).toBe(repeated ? UNSAFE : 'accepted');
		}),
		{ numRuns: 400 }
	);
});

test('a pattern is rejected exactly when it refers back to a group', () => {
	const fillerArb = fc.array(fc.constantFrom('a', '\\d', '\\k', '\\\\k<', '[\\1]', '\\\\1', '(x)'), { minLength: 1, maxLength: 4 }).map((parts) => parts.join(''));
	const referenceArb = fc.oneof(fc.integer({ min: 1, max: 9 }).map((n) => `\\${n}`), fc.constantFrom('\\k<w>', '\\\\\\k<w>'));
	fc.assert(
		fc.property(fillerArb, fc.option(referenceArb, { nil: null }), fillerArb, (before, reference, after) => {
			expect(verdict(`${before}${reference ?? ''}${after}`)).toBe(reference === null ? 'accepted' : UNSAFE);
		}),
		{ numRuns: 300 }
	);
});

test('patterns that backtrack catastrophically are rejected', () => {
	fc.assert(
		fc.property(fc.constantFrom('a', 'b', 'x', 'z'), fc.constantFrom('+', '*'), (c, quantifier) => {
			for (const pattern of [`(${c}|${c}${c})${quantifier}$`, `(${c}+)+$`, `(${c}|${c})${quantifier}`]) expect(verdict(pattern)).toBe(UNSAFE);
		}),
		{ numRuns: 8 }
	);
});

test('length is checked first: over 256 characters is unsafe even when it would not compile', () => {
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 256 }), fc.integer({ min: 257, max: 400 }), fc.boolean(), (short, long, broken) => {
			expect(verdict('a'.repeat(short))).toBe('accepted');
			expect(verdict(`${broken ? '(' : 'a'}${'a'.repeat(long - 1)}`)).toBe(UNSAFE);
			expect(verdict(`(${'a'.repeat(short % 200)}`)).toContain('rule #7 has an invalid regex');
		}),
		{ numRuns: 30 }
	);
});

test('a pattern recheck cannot analyze is rejected and reported, judged without regard to case', async () => {
	const { checkSync } = await import('recheck');
	fc.assert(
		fc.property(fc.stringMatching(/^[a-z]{1,12}$/), (pattern) => {
			vi.mocked(checkSync).mockClear();
			vi.mocked(console.warn).mockClear();
			recheck.failure = new Error('recheck exploded');
			expect(verdict(pattern)).toBe(UNSAFE);
			expect(console.warn).toHaveBeenCalledWith(expect.any(String), recheck.failure);
			recheck.failure = null;
			expect(verdict(pattern)).toBe('accepted');
			expect(vi.mocked(checkSync).mock.calls).toEqual([[pattern, 'i'], [pattern, 'i']]);
		}),
		{ numRuns: 10 }
	);
});

test('a stored rule with a wrong type, action or pattern is refused by id, whatever it is stored beside', () => {
	const faultArb = fc.oneof(
		fc.stringMatching(/^[a-z]{1,8}$/).filter((type) => !['keyword', 'regex', 'user'].includes(type)).map((type) => ({ patch: { type }, message: 'unsupported type' })),
		fc.stringMatching(/^[a-z]{1,8}$/).filter((action) => !['hold', 'reject', 'delete', 'ban'].includes(action)).map((action) => ({ patch: { action }, message: 'unsupported action' })),
		fc.constantFrom('', null as unknown as string).map((pattern) => ({ patch: { pattern }, message: 'empty pattern' }))
	);
	fc.assert(
		fc.property(faultArb, fc.integer({ min: 2, max: 999 }), fc.boolean(), ({ patch, message }, id, first) => {
			const broken = { ...rule('(', 'keyword', id), ...patch };
			const rules = [rule('spam', 'keyword', 1)];
			rules.splice(first ? 0 : 1, 0, broken);
			expect(() => matchRule('text', 'author', rules)).toThrow(`rule #${id} has an`);
			expect(() => validateRule(broken)).toThrow(message);
		})
	);
});

const wordArb = fc.stringMatching(/^[a-z]{1,6}$/);
const mixed = (text: string, casing: boolean[]) => [...text].map((c, i) => (casing[i % casing.length] ? c.toUpperCase() : c)).join('');
const casingArb = fc.array(fc.boolean(), { minLength: 1, maxLength: 8 });
const ruleSpecArb = fc.record({ type: fc.constantFrom('keyword', 'regex', 'user'), word: wordArb, casing: casingArb });

test('keyword and regex rules read the text ignoring case, user rules read only the author, and the longest pattern wins', () => {
	fc.assert(
		fc.property(fc.array(ruleSpecArb, { minLength: 1, maxLength: 6 }), fc.array(wordArb, { maxLength: 6 }), wordArb, casingArb, (specs, words, author, casing) => {
			const rules = specs.map((spec, i) => rule(spec.type === 'user' ? spec.word : mixed(spec.word, spec.casing), spec.type, i + 1));
			const text = mixed(words.join(' '), casing);
			const matching = rules.filter((r) => (r.type === 'user' ? r.pattern === author : text.toLowerCase().includes(r.pattern.toLowerCase())));
			const longest = Math.max(...matching.map((r) => r.pattern.length));
			// Equal lengths keep the first stored rule.
			const expected = matching.find((r) => r.pattern.length === longest) ?? null;
			expect(matchRule(text, author, rules)).toBe(expected);
			expect(matchPreparedRule(text, author, prepareRules(rules))).toBe(expected);
		}),
		{ numRuns: 300 }
	);
});

test('only regex rules are compiled', () => {
	fc.assert(
		fc.property(fc.constantFrom('keyword', 'user'), wordArb, (type, word) => {
			const broken = rule(`(${word}`, type, 1);
			const regex = rule(word, 'regex', 2);
			const prepared = prepareRules([broken, regex]);
			expect(prepared.find((p) => p.rule === broken)!.compiled).toBeNull();
			expect(prepared.find((p) => p.rule === regex)!.compiled!.test(word.toUpperCase())).toBe(true);
		}),
		{ numRuns: 20 }
	);
});
