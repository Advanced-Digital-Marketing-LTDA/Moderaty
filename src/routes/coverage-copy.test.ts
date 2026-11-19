import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { visibleText } from './blogs/article-text';
import Homepage from './+page.svelte';
import HowItWorks from './how-it-works/+page.svelte';
import HateArticle from './blogs/how-to-deal-with-hate-comments-on-youtube/+page.svelte';
import SpamArticle from './blogs/how-to-stop-spam-and-scam-comments-on-youtube/+page.svelte';
import RoutineGuide from './guides/comment-review-routine/+page.svelte';
import ModerationGuide from './guides/youtube-comment-moderation/+page.svelte';
import CommentSharkComparison from './moderaty-vs-commentshark/+page.svelte';
import EstimatorPage from './tools/youtube-income-estimator/+page.svelte';
import { HOMEPAGE_FAQ_ENTRIES } from '$lib/landing/faq';
import { SPAM_COMMENTS } from '$lib/blogs/spam-comments';
import { llmsTxt } from '$lib/server/siteIndex';

// Public copy says what Moderaty moderates: comments and replies. "Top-level"
// stays only where a feature really reads top-level comments alone (history
// scans, the feedback digest, dry-run previews), so a sentence that uses it
// has to be about one of those features.
vi.mock('$app/state', () => ({
	page: { get data() { return { locale: 'en', canonical: null }; }, url: new URL('https://moderaty.example/') }
}));
vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'https://moderaty.example' } }));

const ORIGIN = 'https://moderaty.example';
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const pageData = (path = '/') => ({ locale: 'en' as const, canonical: new URL(path, ORIGIN).href, siteOrigin: ORIGIN });
const text = ({ body, head }: { body: string; head: string }) => flat(visibleText(`${head}${body}`));

const HOW_IT_WORKS = () => text(render(HowItWorks, { props: { data: pageData('/how-it-works/') } }));
const COMPARISON = () => text(render(CommentSharkComparison, { props: { data: pageData() } }));

const SOURCES: Array<[string, () => string]> = [
	['homepage', () => text(render(Homepage, { props: { data: pageData() } }))],
	['how it works', () => HOW_IT_WORKS()],
	['hate comments article', () => text(render(HateArticle, { props: { data: pageData() } }))],
	['spam comments article', () => text(render(SpamArticle, { props: { data: pageData() } }))],
	['comment review routine guide', () => text(render(RoutineGuide, { props: { data: pageData() } }))],
	['moderation guide', () => text(render(ModerationGuide, { props: { data: pageData() } }))],
	['CommentShark comparison', () => COMPARISON()],
	['income estimator', () => text(render(EstimatorPage, { props: { data: pageData() } }))],
	['homepage FAQ', () => flat(HOMEPAGE_FAQ_ENTRIES.map((entry) => `${entry.q} ${entry.a}`).join(' '))],
	['spam article description', () => SPAM_COMMENTS.description],
	['llms.txt', () => LLMS]
];

const LLMS = flat(llmsTxt().replace(/^> ?/gm, ''));
const sentences = (text: string) => text.split(/(?<=[.!?])\s+/);
const FEATURES_THAT_READ_TOP_LEVEL_ONLY = /history|digest|feedback|preview|dry.?run/i;

test.each(SOURCES)('%s names top-level comments only for features that read nothing else', (_name, read) => {
	const stray = sentences(read()).filter((sentence) => /top-level/i.test(sentence) && !FEATURES_THAT_READ_TOP_LEVEL_ONLY.test(sentence));
	expect(stray).toEqual([]);
});

test.each(SOURCES)('%s does not say replies are outside the scanning scope', (_name, read) => {
	const denied = sentences(read()).filter((sentence) => /repl(?:y|ies)\b[^.]*\b(?:outside|not covered|not scanned)|(?:does|do) not scan replies|\bno replies\b/i.test(sentence) && !FEATURES_THAT_READ_TOP_LEVEL_ONLY.test(sentence));
	expect(denied).toEqual([]);
});

test('the comparison page and the how-it-works page name replies where they list what Moderaty checks', () => {
	expect(HOW_IT_WORKS()).toMatch(/comments and replies/i);
	expect(COMPARISON()).toMatch(/comments and replies/i);
	expect(LLMS).toMatch(/comments and replies/i);
});
