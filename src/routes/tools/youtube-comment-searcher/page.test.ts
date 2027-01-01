import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';

vi.mock('$app/state', () => ({ navigating: { to: null }, page: { url: new URL('https://preview.example/tools/youtube-comment-searcher/') } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import { withoutHtmlComments } from '../../blogs/article-text';
import Page from './+page@.svelte';
import { minutesLabel } from '$lib/tools/commentSearchFormat';
import { COMMENT_SEARCH_VIDEO_ALLOWANCE } from '$lib/tools/commentSearchLimits';
import type { AllowanceState, SearchFailure, SearchFailureKind, SearchState } from '$lib/tools/commentSearchTypes';
import { FAILURE_COPY, YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';

const word = fc.stringMatching(/^[a-z]{1,10}$/);
// The failures that leave no video to show.
const WITHOUT_VIDEO: readonly SearchFailureKind[] = ['invalid_link', 'video_unavailable', 'video_limit'];
const failureOf = (kinds: readonly SearchFailureKind[]) => fc.record({ kind: fc.constantFrom(...kinds), retryAfterSeconds: fc.integer({ min: 1, max: 7200 }) })
	.map(({ kind, retryAfterSeconds }): SearchFailure => (kind === 'rate_limited' ? { kind, retryAfterSeconds } : { kind }));
const video = fc.record({ id: fc.stringMatching(/^[A-Za-z0-9_-]{11}$/), title: word, channelTitle: word, viewCount: fc.nat(1_000_000), commentCount: fc.nat(100_000) })
	.map((one) => ({ ...one, thumbnailUrl: `https://i.ytimg.com/vi/${one.id}/mqdefault.jpg`, commentsDisabled: false }));
const comments = fc.uniqueArray(word, { maxLength: 3 }).map((words) => words.map((text, index) => ({
	id: `c${index}`, isReply: false, author: `@${text}`, avatarUrl: null, publishedAt: '2026-12-06T10:00:00Z', text: `${text} elephants`, likeCount: 0, replyCount: 0, url: `https://www.youtube.com/watch?v=x&lc=c${index}`
})));
const results = fc.record({ comments, nextPageToken: fc.option(word) });

const withVideo = fc.record({ video, query: fc.option(word), results: fc.option(results), failure: fc.option(failureOf(Object.keys(FAILURE_COPY).filter((kind) => kind !== 'no_match' && !WITHOUT_VIDEO.includes(kind as SearchFailureKind)) as SearchFailureKind[]), { freq: 2 }) })
	.map((state): SearchState => ({ ...state, input: state.video.id, results: state.failure || !state.query ? null : state.results }));
const withoutVideo = fc.record({ input: word, query: fc.option(word), failure: failureOf([...WITHOUT_VIDEO, 'rate_limited', 'failed']) })
	.map((state): SearchState => ({ ...state, video: null, results: null }));
const allowance = fc.oneof(
	fc.constant<AllowanceState>({ ok: false, failure: { kind: 'failed' } }),
	fc.constantFrom('visitor' as const, 'free' as const, 'paid' as const).chain((tier) => {
		const limit = COMMENT_SEARCH_VIDEO_ALLOWANCE[tier];
		return fc.integer({ min: 0, max: limit + 1 }).map((used): AllowanceState => ({ ok: true, allowance: { used, limit, tier } }));
	})
);

const has = (body: string, pattern: RegExp) => pattern.test(body);

test('the finder offers exactly what the search and the allowance call for, and works without JavaScript', () => {
	fc.assert(
		fc.property(fc.option(fc.oneof(withVideo, withoutVideo)), allowance, (search, left) => {
			const drawn = render(Page, { props: { data: { siteOrigin: 'https://preview.example', canonical: null, locale: 'en' as const, search: search as never, allowance: left } } }).body;
			const body = withoutHtmlComments(drawn).split('<section class="promo')[0];
			const loaded = search?.video ?? null;
			const refused = search?.failure?.kind === 'video_limit';
			const exhausted = left.ok && (refused || left.allowance.used >= left.allowance.limit);

			const linkBox = body.match(new RegExp(`<form class="link-form[^"]*" method="GET" action="${YOUTUBE_COMMENT_SEARCHER.path}"[\\s\\S]*?</form>`))?.[0];
			expect(linkBox !== undefined).toBe(!loaded && !exhausted);
			if (linkBox) {
				expect(linkBox).toMatch(/<label for="comment-search-link"/);
				const field = /<input[^>]*id="comment-search-link"[^>]*>/.exec(linkBox)![0];
				expect(field).toContain('name="v"');
				expect(field).toContain(`value="${search?.input ?? ''}"`);
			}

			const prompt = body.match(/<section class="limit-cta[\s\S]*?<\/section>/)?.[0];
			expect(prompt !== undefined).toBe(!loaded && exhausted);
			if (prompt && left.ok) expect(has(prompt, /href="\/pricing"/)).toBe(left.allowance.tier !== 'paid');

			// A loaded video stays searchable, whatever the allowance says.
			expect(has(body, /id="comment-search-query"/)).toBe(loaded !== null);
			if (loaded) {
				expect(body).toContain(loaded.title);
				expect(body).toMatch(/<label for="comment-search-query"/);
				expect(body).toContain(`<input type="hidden" name="v" value="${loaded.id}"`);
				expect(/<input[^>]*id="comment-search-query"[^>]*>/.exec(body)![0]).toContain(`value="${search!.query ?? ''}"`);
			}

			const failure = search?.failure && !refused ? search.failure : left.ok ? null : left.failure;
			expect(has(body, /role="alert"/)).toBe(failure !== null);
			for (const [kind, copy] of Object.entries(FAILURE_COPY)) {
				if (kind !== 'no_match') expect(body.includes(copy.title), kind).toBe(failure !== null && copy.title === FAILURE_COPY[failure.kind].title);
			}
			if (failure?.retryAfterSeconds !== undefined) expect(body).toContain(FAILURE_COPY.rate_limited.body.replace('{minutes}', minutesLabel(failure.retryAfterSeconds)));

			const shown = failure ? null : (search?.results ?? null);
			const none = shown !== null && shown.comments.length === 0 && !shown.nextPageToken;
			expect(body.includes(FAILURE_COPY.no_match.title)).toBe(none);
			expect(has(body, /class="btn secondary load-more/)).toBe(Boolean(shown?.nextPageToken));
			const texts = [...body.matchAll(/<p class="text[^"]*"[^>]*>([\s\S]*?)<\/p>/g)];
			// The server sends each comment whole, unclamped.
			expect(texts.map(([, text]) => text)).toEqual(shown?.comments.map((comment) => comment.text) ?? []);
			for (const [tag] of texts) expect(tag).not.toContain('clamped');
		}),
		{ numRuns: 300 }
	);
});
