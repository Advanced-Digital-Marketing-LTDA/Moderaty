import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { applyPageResult, autoLoadTarget, freshPaging, type Paging, type PageResult } from './commentSearchPaging';
import type { SearchComment } from './commentSearchTypes';

const comment = (id: string): SearchComment => ({ id, isReply: false, author: '@a', avatarUrl: null, publishedAt: '2026-12-06T10:00:00Z', text: id, likeCount: 0, replyCount: 0, url: 'u' });
// A small pool of IDs, so pages often repeat comments already shown.
const page = fc.uniqueArray(fc.integer({ min: 0, max: 20 }), { maxLength: 8 }).map((ids) => ids.map((id) => comment(`c${id}`)));
const token = fc.option(fc.string({ minLength: 1 }), { nil: null });
const failure = fc.constantFrom('youtube_refused', 'failed', 'rate_limited').map((kind) => ({ kind }) as const);
const paging: fc.Arbitrary<Paging> = fc.record({
	more: page.map((list) => list.map((one, index) => ({ comment: one, index }))),
	nextToken: token,
	failure: fc.option(failure, { nil: null }),
	autoLoadPaused: fc.boolean()
});

test('a next page adds only comments not yet shown, in order, and takes the new token', () => {
	fc.assert(
		fc.property(paging, page, page, token, (current, firstPage, comments, nextPageToken) => {
			const next = applyPageResult(current, current, firstPage, { ok: true, page: { comments, nextPageToken } });
			const shown = new Set([...firstPage, ...current.more.map((item) => item.comment)].map((one) => one.id));
			const added = next.more.slice(current.more.length);
			expect(next.more.slice(0, current.more.length)).toEqual(current.more);
			expect(added.map((item) => item.comment)).toEqual(comments.filter((one) => !shown.has(one.id)));
			expect(added.map((item) => item.index)).toEqual([...added.keys()]);
			expect(next).toMatchObject({ nextToken: nextPageToken, failure: null, autoLoadPaused: current.autoLoadPaused });
		})
	);
});

test('a failed page keeps everything loaded, shows the failure and pauses auto-loading', () => {
	fc.assert(
		fc.property(paging, page, failure, (current, firstPage, why) => {
			const next = applyPageResult(current, current, firstPage, { ok: false, failure: why });
			expect(next).toEqual({ ...current, failure: why, autoLoadPaused: true });
		})
	);
});

test('an answer for a search that has since changed is dropped', () => {
	const result: fc.Arbitrary<PageResult> = fc.oneof(
		fc.record({ ok: fc.constant(true as const), page: fc.record({ comments: page, nextPageToken: token }) }),
		fc.record({ ok: fc.constant(false as const), failure })
	);
	fc.assert(
		fc.property(paging, token, page, result, (started, nextToken, firstPage, answer) => {
			const newer = freshPaging(nextToken);
			expect(newer).toEqual({ more: [], nextToken, failure: null, autoLoadPaused: false });
			expect(applyPageResult(newer, started, firstPage, answer)).toBe(newer);
		})
	);
});

test('a link loads its video unless that video is already on its way, and other text loads nothing', () => {
	const videoId = fc.stringMatching(/^[A-Za-z0-9_-]{11}$/);
	fc.assert(
		fc.property(videoId, videoId, fc.constantFrom('', 'https://youtu.be/', 'youtube.com/watch?v='), (id, other, prefix) => {
			const text = prefix + id;
			expect(autoLoadTarget(text, null)).toBe(id);
			expect(autoLoadTarget(text, id)).toBeNull();
			if (other !== id) expect(autoLoadTarget(text, other)).toBe(id);
			expect(autoLoadTarget(`${text} and more`, null)).toBeNull();
		})
	);
});
