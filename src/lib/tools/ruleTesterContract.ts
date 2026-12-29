import type { RuleAction, ValidatedRule } from '$lib/rules';

// Shared by the page and its worker. The page imports only this file, so the regex checker downloads when a test runs.
export const MAX_RULES = 10;
export const MAX_COMMENTS = 20;
export const MAX_COMMENT_LENGTH = 10_000;

export interface RuleDraft {
	type: string;
	pattern: string;
	action: string;
}

export interface SampleComment {
	text: string;
	/** Only blocked-user rules read this. */
	authorChannelId: string;
}

export interface RuleTestInput {
	rules: RuleDraft[];
	comments: SampleComment[];
}

export interface CommentOutcome {
	text: string;
	/** The rule that decides the comment, or null when none matches and AI scoring would come next. */
	match: { ruleNumber: number; type: ValidatedRule['type']; pattern: string; action: RuleAction } | null;
}

export type RuleTestRun = { ok: true; results: CommentOutcome[] } | { ok: false; errors: string[] };
