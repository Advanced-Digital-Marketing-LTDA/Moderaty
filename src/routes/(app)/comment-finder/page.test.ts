import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import Page from './+page.svelte';
import type { AllowanceState, SearchState } from '$lib/tools/commentSearchTypes';
import { APP_COMMENT_FINDER_PATH, SEARCH_BOX_COPY, YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';

type PageData = Parameters<typeof Page>[1]['data'];
const VIDEO = { id: 'jNQXAC9IVRw', title: 'Me at the zoo', channelTitle: 'jawed', thumbnailUrl: null, viewCount: 1, commentCount: 1, commentsDisabled: false };
const SEARCH: SearchState = { input: VIDEO.id, video: VIDEO, query: null, results: null, failure: null };
const ALLOWANCE: AllowanceState = { ok: true, allowance: { used: 1, limit: 25, signedIn: true } };

test('clearing the loaded video keeps the reader in the dashboard finder', () => {
	const data: Pick<PageData, 'locale' | 'search' | 'allowance'> = { locale: 'en', search: SEARCH, allowance: ALLOWANCE };
	const { body } = render(Page, { props: { data: data as PageData } });
	const label = SEARCH_BOX_COPY.clearVideo(VIDEO.title);
	const clear = body.match(new RegExp(`<a class="clear[^"]*" href="([^"]+)" aria-label="${label}"`));
	expect(clear?.[1]).toBe(APP_COMMENT_FINDER_PATH);
	expect(body).not.toContain(`href="${YOUTUBE_COMMENT_SEARCHER.path}"`);
});
