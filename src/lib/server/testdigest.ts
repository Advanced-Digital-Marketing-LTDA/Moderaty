// Test helper: a fake classifier for the feedback digest. Tests only — never imported by app code.
// Each comment's text IS the verdict the model returns for it, so a test states a comment and its
// classification in one value and nothing has to be kept in step.
import { chatReply, readChat, stubChat } from './testopenai';

/** Different wordings of the same feedback, and the wording the merge pass gives them. */
export const THEMES: Record<string, string> = { 'too quiet': 'audio is quiet', 'volume is low': 'audio is quiet', 'part 2 when': 'next video', 'next episode': 'next video', 'more maps': 'more maps' };

export interface Verdict {
	category: string;
	claim: string;
	hasAbuse: boolean;
}

/** Comment text the fake classifier answers with `verdict`, or cannot classify at all when it is null. */
export const commentText = (verdict: Verdict | null, seed: unknown, padding = 0) => (verdict ? JSON.stringify({ ...verdict, seed }) + ' '.repeat(padding) : `unclassifiable ${seed}`);

export interface Classifier {
	fetch: ReturnType<typeof stubChat>;
	/** Texts sent for classification, and claim batches sent for merging. */
	classified: string[];
	merged: Array<Array<{ i: number; category: string; claim: string }>>;
}

/** Answers classification from the comment itself and merges claims by THEMES, or badly when `mergeBroken`. */
export function stubClassifier({ mergeBroken = false, beforeReply }: { mergeBroken?: boolean; beforeReply?: () => unknown } = {}): Classifier {
	const seen: Omit<Classifier, 'fetch'> = { classified: [], merged: [] };
	const fetch = stubChat(async (init) => {
		const { payload } = readChat(init);
		const at = payload.indexOf('\n\nComment: ');
		if (at >= 0) {
			const text = payload.slice(at + '\n\nComment: '.length);
			seen.classified.push(text);
			await beforeReply?.();
			return chatReply(text);
		}
		const items = JSON.parse(payload) as Classifier['merged'][number];
		seen.merged.push(items);
		const themes = Object.entries(Object.groupBy(items, ({ claim }) => THEMES[claim])).map(([claim, members]) => ({ claim, members: members!.map(({ i }) => i) }));
		return chatReply(mergeBroken ? 'not json' : JSON.stringify({ themes }));
	});
	return { fetch, ...seen };
}
