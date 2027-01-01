import fc from 'fast-check';
import { expect, test } from 'vitest';
import { DEFAULT_THRESHOLD, MAX_EVIDENCE, findingSummary, groupFeedback, normalizeClaimKey } from './feedbackGroup';
import './testarbitraries';

const CATEGORIES = ['question', 'criticism', 'correction', 'request'] as const;
const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);
/** Ways of typing one claim that change nothing about what it says. */
const STYLES = [
	(claim: string) => claim,
	(claim: string) => claim.toUpperCase(),
	(claim: string) => `  ${claim}?!`,
	(claim: string) => claim.replaceAll(' ', ' - '),
	(claim: string) => claim.normalize('NFD').replace(/[\u0300-\u036f]/g, ''),
	(claim: string) => claim.normalize('NFD')
];
const CLAIMS = ['the audio is loud', 'o áudio está alto', 'zażółć gęślą jaźń', 'субтитры на русском', 'subtítulos en español', 'part 2', 'part 3'];
/** The same instant, optionally written with an offset that sorts differently as text. */
const at = (ms: number, offset: boolean) => (offset ? new Date(ms + 5.5 * 3_600_000).toISOString().replace('Z', '+05:30') : new Date(ms).toISOString());

const supporterArb = fc.record({ style: fc.constantFrom(...STYLES), day: fc.nat({ max: 5 }), offset: fc.boolean(), hasAbuse: fc.boolean(), text: fc.constantFrom('same words', 'Same words!', 'other', 'a longer comment', '😂', '🎉', ' 😂 ', '字幕'), repeats: fc.constantFrom(1, 1, 1, 2) });
const themeArb = fc.record({
	category: fc.constantFrom(...CATEGORIES),
	claim: fc.constantFrom(...CLAIMS),
	groupingSource: fc.constantFrom<'theme' | 'original' | undefined>('theme', 'original', undefined),
	supporters: fc.array(supporterArb, { minLength: 1, maxLength: 8 })
});
const themesArb = fc.uniqueArray(themeArb, { maxLength: 6, selector: (theme) => `${theme.category}|${theme.claim}|${theme.groupingSource ?? 'original'}` });

const commentsOf = (themes: Array<typeof themeArb extends fc.Arbitrary<infer T> ? T : never>) =>
	themes.map(({ category, claim, groupingSource, supporters }, theme) =>
		supporters.map(({ style, day, offset, hasAbuse, text }, index) => ({ commentId: `t${theme}-${index}`, category, claim: style(claim), groupingSource, hasAbuse, text, publishedAt: at(START + day * DAY, offset) }))
	);

test('comments making the same claim form one finding, other themes stay apart, and small or disabled ones are only counted', () => {
	fc.assert(
		fc.property(themesArb, fc.option(fc.subarray([...CATEGORIES]), { nil: undefined }), fc.option(fc.integer({ min: 1, max: 6 }), { nil: undefined }), fc.nat({ max: 3 }), (themes, categories, threshold, none) => {
			const groups = commentsOf(themes);
			// The same comment listed twice is still one supporter; a comment without feedback is nothing at all.
			const input = [
				...groups.flatMap((group, theme) => group.flatMap((comment, index) => Array.from({ length: themes[theme].supporters[index].repeats }, () => comment))),
				...Array.from({ length: none }, (_, index) => ({ commentId: `none-${index}`, category: 'none', claim: '', hasAbuse: true, text: 'wow', publishedAt: at(START, false) }))
			];
			const enabled = (category: string) => !categories || (categories as string[]).includes(category);
			const surfaced = groups.filter((group) => enabled(group[0].category) && group.length >= (threshold ?? DEFAULT_THRESHOLD));

			const { findings, pooled } = groupFeedback(input, { categories, threshold });

			const shape = (supporterCount: number, category: string, latest: number, summary: string) => ({ supporterCount, category, latest, summary });
			const expected = surfaced.map((group) => shape(group.length, group[0].category, Math.max(...group.map((comment) => Date.parse(comment.publishedAt))), findingSummary(group[0].category, group.length, group[0].claim)));
			const actual = findings.map((finding) => shape(finding.supporterCount, finding.category, Date.parse(finding.latestAt), finding.summary));
			const sorted = (list: typeof expected) => list.map((finding) => JSON.stringify(finding)).toSorted();
			expect(sorted(actual)).toEqual(sorted(expected));
			// Most supported first, then most recent, then by wording.
			for (const [index, finding] of actual.entries()) {
				if (index === 0) continue;
				const previous = actual[index - 1];
				const order = previous.supporterCount - finding.supporterCount || previous.latest - finding.latest || finding.summary.localeCompare(previous.summary);
				expect(order).toBeGreaterThanOrEqual(0);
			}
			if (surfaced.length === 0) {
				const disabledRepeats = input.filter((comment) => comment.category !== 'none' && !enabled(comment.category)).length;
				expect(pooled).toBe(disabledRepeats + groups.filter((group) => enabled(group[0].category)).flat().length);
			}
		}),
		{ numRuns: 300 }
	);
});

test('evidence shows each wording once, clean before flagged, then short, then recent, and no more than the cap', () => {
	const wording = (text: string) => (text.includes('ame words') ? 'same words' : text.trim());
	fc.assert(
		fc.property(fc.array(supporterArb, { minLength: 1, maxLength: 14, size: 'max' }), (supporters) => {
			const [comments] = commentsOf([{ category: 'question', claim: 'part 2', groupingSource: 'theme', supporters }]);
			const [{ evidence }] = groupFeedback(comments, { threshold: 1 }).findings;
			const wordings = evidence.map((comment) => wording(comment.text));
			expect(evidence).toHaveLength(Math.min(MAX_EVIDENCE, new Set(comments.map((comment) => wording(comment.text))).size));
			expect(new Set(wordings).size).toBe(evidence.length);
			const rank = (a: (typeof comments)[number], b: (typeof comments)[number]) =>
				Number(a.hasAbuse) - Number(b.hasAbuse) || a.text.length - b.text.length || Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || a.commentId.localeCompare(b.commentId);
			for (const [index, shown] of evidence.entries()) {
				expect(comments).toContainEqual(shown);
				if (index) expect(rank(evidence[index - 1] as (typeof comments)[number], shown as (typeof comments)[number])).toBeLessThan(0);
				// Whatever was left out ranks below what is shown, unless its wording is already there.
				for (const comment of comments) if (!wordings.slice(0, index).includes(wording(comment.text))) expect(rank(shown as (typeof comments)[number], comment)).toBeLessThanOrEqual(0);
			}
		}),
		{ numRuns: 300 }
	);
});

test('a claim that says nothing, or nothing but abuse, is counted and never becomes a finding', () => {
	fc.assert(
		fc.property(fc.array(fc.constantFrom('', '...', '!!!', '😂', 'fuck this shit', 'you idiot'), { maxLength: 8 }), (claims) => {
			const result = groupFeedback(claims.map((claim, index) => ({ commentId: `c${index}`, category: 'criticism', claim, hasAbuse: false, text: 'text', publishedAt: at(START, false) })), { threshold: 1 });
			expect(result).toEqual({ findings: [], pooled: claims.length });
		})
	);
});

test('a claim key ignores typing style and keeps different claims, in any script, apart', () => {
	fc.assert(
		fc.property(fc.constantFrom(...CLAIMS, '字幕を付けて'), fc.constantFrom(...CLAIMS, '字幕を付けて'), fc.constantFrom(...STYLES), (claim, other, style) => {
			expect(normalizeClaimKey(style(claim))).toBe(normalizeClaimKey(claim));
			expect(normalizeClaimKey(claim)).not.toBe('');
			expect(normalizeClaimKey(claim)).toBe(normalizeClaimKey(claim).toLowerCase());
			// Words stay words: running them together is another claim.
			expect(normalizeClaimKey(claim).split(' ')).toHaveLength(claim.split(' ').length);
			expect(normalizeClaimKey(claim) === normalizeClaimKey(other)).toBe(claim === other);
		})
	);
});

test('a summary states how many comments said what, and an unknown category is refused', () => {
	fc.assert(
		fc.property(fc.constantFrom(...CATEGORIES), fc.integer({ min: 1, max: 500 }), fc.string({ minLength: 1 }), (category, supporters, claim) => {
			const summary = findingSummary(category, supporters, claim);
			expect(summary.endsWith(`: ${claim}`)).toBe(true);
			expect(summary.startsWith(supporters === 1 ? 'One comment ' : `${supporters} comments `)).toBe(true);
			// Each category reads differently, and none leaks an undefined verb.
			expect(new Set(CATEGORIES.map((each) => findingSummary(each, supporters, claim))).size).toBe(CATEGORIES.length);
			expect(() => findingSummary(`${category}s`, supporters, claim)).toThrow(`${category}s`);
		})
	);
});
