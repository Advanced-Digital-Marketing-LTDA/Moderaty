import { matchPreparedRule, prepareRules, validateRule, type RuleRow } from '$lib/rules';
import { MAX_COMMENTS, MAX_COMMENT_LENGTH, MAX_RULES, type RuleDraft, type RuleTestRun, type SampleComment } from './ruleTesterContract';

function ruleError(rule: RuleRow): string | null {
	try {
		validateRule(rule);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function inputErrors(rules: RuleRow[], comments: SampleComment[]): string[] {
	if (rules.length === 0) return ['Add at least one rule.'];
	if (rules.length > MAX_RULES) return [`Test up to ${MAX_RULES} rules at a time.`];
	if (comments.length === 0) return ['Add at least one sample comment.'];
	if (comments.length > MAX_COMMENTS) return [`Test up to ${MAX_COMMENTS} comments at a time.`];
	if (comments.some((comment) => comment.text.length > MAX_COMMENT_LENGTH)) {
		return [`Keep each comment to ${MAX_COMMENT_LENGTH.toLocaleString('en-US')} characters or fewer.`];
	}
	return rules.map(ruleError).filter((error) => error !== null);
}

/** Runs sample comments through the rules. A rule's id is its position on the page, so engine errors name the right row. */
export function testRules(drafts: RuleDraft[], samples: SampleComment[]): RuleTestRun {
	const rules = drafts.map((draft, index) => ({ id: index + 1, type: draft.type, pattern: draft.pattern.trim(), action: draft.action }));
	const comments = samples.filter((sample) => sample.text.trim() !== '');
	const errors = inputErrors(rules, comments);
	if (errors.length > 0) return { ok: false, errors };

	const prepared = prepareRules(rules);
	return {
		ok: true,
		results: comments.map(({ text, authorChannelId }) => {
			const rule = matchPreparedRule(text, authorChannelId.trim(), prepared);
			return { text, match: rule && { ruleNumber: rule.id, type: rule.type, pattern: rule.pattern, action: rule.action } };
		})
	};
}
