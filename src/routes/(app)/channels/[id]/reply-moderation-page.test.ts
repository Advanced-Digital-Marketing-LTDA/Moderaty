// The overview's reply moderation section, for any checkpoint a channel can be in.
import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { replyCheckShortfall, replyCheckStatus } from '$lib/replyCheckStatus';
import { NOW, channel, pageData, role } from '../../../../../tests/support/channelData';
import { visibleText, withoutHtmlComments } from '../../../blogs/article-text';

import Page from './+page.svelte';

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
	vi.useRealTimers();
});

const pause = fc.constantFrom('paused-quota-today' as const, null);
const draw = (data: unknown) => withoutHtmlComments(render(Page, { props: { data, form: null } as never }).body);

test('the status reports the recheck’s own state and shortfall, and only an owner can change the setting', () => {
	fc.assert(
		fc.property(channel, role, pause, (ch, orgRole, replyPause) => {
			const body = draw({ ...pageData(ch, orgRole), replyPause });
			const tag = /<p[^>]*data-state="[^"]*"[^>]*>/.exec(body)![0];
			const state = replyCheckStatus(ch, NOW, replyPause);
			expect(tag).toContain(`data-state="${state}"`);
			const shortfall = replyCheckShortfall(ch);
			expect(/data-shortfall="(\d+)"/.exec(tag)?.[1]).toBe(shortfall > 0 ? String(shortfall) : undefined);

			const form = /<form[^>]*action="\?\/setModerateReplies"[^>]*>([\s\S]*?)<\/form>/.exec(body)?.[1];
			expect(form !== undefined).toBe(orgRole === 'owner');
			if (form === undefined) {
				expect(body).not.toContain('name="enabled"');
				return;
			}
			const boxTag = /<input[^>]*type="checkbox"[^>]*>/.exec(form)![0];
			expect(/\schecked(?=[\s=/>])/.test(boxTag)).toBe(state !== 'off');
			expect(form).toContain(`for="${/id="([^"]*)"/.exec(boxTag)![1]}"`);
			// The unticked value follows the box: the action reads the first one.
			expect([...form.matchAll(/name="enabled" value="(\w+)"/g)].map((match) => match[1])).toEqual(['true', 'false']);
			expect(/<button[^>]*type="submit"[^>]*aria-label="([^"]*)"/.exec(form)![1]).toContain(ch.title);
		})
	);
});

test('each state reads differently', () => {
	fc.assert(
		fc.property(channel, (generated) => {
			const long = new Date(Date.parse(NOW) - 24 * 3_600_000).toISOString();
			const since = new Date(Date.parse(long) - 3_600_000).toISOString();
			const checkpoint = (moderateRepliesSince: string | null, replySweepBoundary: string | null, replySweepLastAt: string | null, replyPause: 'paused-quota-today' | null = null) => {
				const ch = { ...generated, moderateRepliesSince, replySweepBoundary, replySweepLastAt, replySweepShortfall: null };
				const body = draw({ ...pageData(ch, 'member'), replyPause });
				return visibleText(/<p[^>]*data-state="[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(body)![1]).replace(/\s+/g, ' ').trim();
			};
			const texts = [
				checkpoint(null, null, null),
				checkpoint(since, null, since),
				checkpoint(since, since, NOW),
				checkpoint(since, since, long),
				checkpoint(since, null, long),
				checkpoint(since, null, long, 'paused-quota-today')
			];
			expect(new Set(texts).size).toBe(texts.length);
			expect(texts).not.toContain('');
		}),
		{ numRuns: 10 }
	);
});
