import { describe, expect, test } from 'vitest';
import { applyPageResult, autoLoadTarget, freshPaging, type Paging } from './commentSearchPaging';
import type { SearchComment } from './commentSearchTypes';

const comment = (id: string): SearchComment => ({ id, isReply: false, author: '@a', avatarUrl: null, publishedAt: '2026-12-06T10:00:00Z', text: id, likeCount: 0, replyCount: 0, url: 'u' });
const ID = 'jNQXAC9IVRw';

describe('applyPageResult', () => {
	test('appends the new comments, skips ones already shown, and takes the next token', () => {
		const started: Paging = { ...freshPaging('P2'), more: [{ comment: comment('b'), index: 0 }] };
		const next = applyPageResult(started, started, [comment('a')], { ok: true, page: { comments: [comment('a'), comment('b'), comment('c')], nextPageToken: 'P3' } });
		expect(next.more.map((item) => item.comment.id)).toEqual(['b', 'c']);
		expect(next.more[1].index).toBe(0);
		expect(next.nextToken).toBe('P3');
		expect(next.failure).toBeNull();
	});

	test('a failure keeps the comments and token, shows the failure and pauses auto-loading', () => {
		const loaded = [{ comment: comment('b'), index: 0 }];
		const started: Paging = { ...freshPaging('P2'), more: loaded };
		const next = applyPageResult(started, started, [comment('a')], { ok: false, failure: { kind: 'youtube_refused' } });
		expect(next).toEqual({ more: loaded, nextToken: 'P2', failure: { kind: 'youtube_refused' }, autoLoadPaused: true });
	});

	test('an answer for a search that has since changed is dropped', () => {
		const started = freshPaging('OLD');
		const newSearch = freshPaging('NEW');
		expect(applyPageResult(newSearch, started, [], { ok: true, page: { comments: [comment('x')], nextPageToken: 'OLD2' } })).toBe(newSearch);
		expect(applyPageResult(newSearch, started, [], { ok: false, failure: { kind: 'failed' } })).toBe(newSearch);
	});
});

describe('autoLoadTarget', () => {
	test('a recognizable link loads its video', () => {
		expect(autoLoadTarget(`https://youtu.be/${ID}`, null)).toBe(ID);
	});

	test('the same link loads its video again on every call while nothing is loading (no memory of earlier loads)', () => {
		expect(autoLoadTarget(ID, null)).toBe(ID);
		expect(autoLoadTarget(ID, null)).toBe(ID);
	});

	test('a video already on its way is not requested twice', () => {
		expect(autoLoadTarget(ID, ID)).toBeNull();
	});

	test('text that is not a link loads nothing', () => {
		expect(autoLoadTarget('hello', null)).toBeNull();
	});
});
