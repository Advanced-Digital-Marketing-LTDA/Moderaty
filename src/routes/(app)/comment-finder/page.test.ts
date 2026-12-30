import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import Page from './+page.svelte';
import { COMMENT_SEARCH_VIDEO_ALLOWANCE } from '$lib/tools/commentSearchLimits';
import type { AllowanceState, SearchState } from '$lib/tools/commentSearchTypes';
import { APP_COMMENT_FINDER_PATH, YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';

type PageData = Parameters<typeof Page>[1]['data'];
const word = fc.stringMatching(/^[a-z]{1,10}$/);
const video = fc.record({
	id: fc.stringMatching(/^[A-Za-z0-9_-]{11}$/),
	title: word,
	channelTitle: word,
	thumbnailUrl: fc.constant(null),
	viewCount: fc.nat(),
	commentCount: fc.nat(),
	commentsDisabled: fc.constant(false)
});
const search = fc.option(video.map((one): SearchState => ({ input: one.id, video: one, query: null, results: null, failure: null })));
const allowance = fc.integer({ min: 0, max: COMMENT_SEARCH_VIDEO_ALLOWANCE.free }).map((used): AllowanceState => ({
	ok: true,
	allowance: { used, limit: COMMENT_SEARCH_VIDEO_ALLOWANCE.free, tier: 'free' }
}));

test('every way through the finder keeps the reader in the dashboard', () => {
	fc.assert(
		fc.property(search, allowance, (state, left) => {
			const data: Pick<PageData, 'locale' | 'search' | 'allowance'> = { locale: 'en', search: state, allowance: left };
			const { body } = render(Page, { props: { data: data as PageData } });
			const targets = [...body.matchAll(/(?:href|action)="([^"]*)"/g)].map((match) => new URL(match[1], 'https://preview.example').pathname);
			expect(targets).not.toContain(YOUTUBE_COMMENT_SEARCHER.path);
			// A loaded video's clear link stays here.
			if (state) {
				const clear = /<a class="clear[^"]*" href="([^"]*)"/.exec(body)![1];
				expect(new URL(clear, 'https://preview.example').pathname).toBe(APP_COMMENT_FINDER_PATH);
			}
			// A loaded video can be searched, and a reader with videos left can load one; both stay here.
			const used = left.ok ? left.allowance.used : 0;
			if (state || used < COMMENT_SEARCH_VIDEO_ALLOWANCE.free) expect(targets).toContain(APP_COMMENT_FINDER_PATH);
		}),
		{ numRuns: 100 }
	);
});
