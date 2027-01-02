// The queue page's rows, names and optimistic decisions. The component runs against state the test holds.
import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { afterEach, expect, test, vi } from 'vitest';
import ReplyTag from '$lib/ReplyTag.svelte';
import Skeleton from '$lib/Skeleton.svelte';
import { relativeTime } from '$lib/relative-time';
import { compileComponent } from '../../../../../../tests/support/compileComponent';
import { visibleText, withoutHtmlComments } from '../../../../blogs/article-text';

const queue = compileComponent(new URL('./+page.svelte', import.meta.url), {
	values: ['confirming', 'flash', 'exiting', 'gone'],
	modules: {
		'$app/forms': { enhance: () => {} },
		'$lib/Skeleton.svelte': { default: Skeleton },
		'$lib/auto-refresh.svelte': { autoRefresh: () => {} },
		'$lib/relative-time': { relativeTime },
		'$lib/ReplyTag.svelte': { default: ReplyTag }
	}
});

afterEach(() => {
	vi.useRealTimers();
});

const word = fc.stringMatching(/^[a-z]{3,12}$/);
const comment = fc.record({
	// Shaped like YouTube comment ids.
	id: fc.stringMatching(/^Ug[A-Za-z0-9]{8}$/),
	text: fc.array(word, { minLength: 1, maxLength: 20 }).map((words) => words.join(' ')),
	publishedAt: fc.constant('2026-07-01T00:00:00Z'),
	reason: fc.option(word.map((tail) => `reason ${tail}`)),
	holdState: fc.constantFrom('completed', 'pending', null),
	isReply: fc.boolean()
});
type Comment = typeof comment extends fc.Arbitrary<infer T> ? T : never;
const rows = fc.uniqueArray(comment, { selector: (one) => one.id, minLength: 1, maxLength: 5 });

function reset() {
	Object.assign(queue.state, { confirming: null, flash: {}, exiting: {}, gone: {} });
}

function draw(pending: Comment[] | undefined, form: unknown = null) {
	const body = withoutHtmlComments(render(queue.Component, { props: { data: { pending }, form } as never }).body);
	const chunks = body.split(/<div class="row-wrap/).slice(1);
	return { body, chunks };
}

const names = (chunk: string) => [...chunk.matchAll(/aria-label="([^"]*)"/g)].map((match) => match[1]);
const posts = (chunk: string) =>
	[...chunk.matchAll(/<form\b[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/form>/g)].map(([, action, inner]) => [action, /name="commentId" value="([^"]*)"/.exec(inner)?.[1]]);
const reasonShown = (chunk: string) => visibleText(/<p class="queue-reason[^"]*">([\s\S]*?)<\/p>/.exec(chunk)![1]).trim();

test('each comment is one row that posts decisions for itself, says why it waits, and names its buttons after itself', () => {
	fc.assert(
		fc.property(rows, (pending) => {
			reset();
			const { body, chunks } = draw(pending);
			expect(chunks).toHaveLength(pending.length);
			expect(body).toContain('<h2');
			for (const [index, one] of pending.entries()) {
				const chunk = chunks[index];
				expect(chunk).toContain(one.text);
				expect(posts(chunk)).toEqual([['?/approve', one.id], ['?/reject', one.id]]);
				expect(chunk.includes('data-reply="true"')).toBe(one.isReply);
				if (one.reason) expect(reasonShown(chunk)).toContain(one.reason);
				else expect(reasonShown(chunk)).toMatch(/\S.*\S/);

				// Approve, reject, delete and ban: four names, each saying which comment, briefly.
				const own = names(chunk);
				expect(new Set(own).size).toBe(4);
				for (const name of own) {
					expect(name).toContain(one.text.slice(0, 40));
					expect(name.length).toBeLessThan(40 + 60);
				}
				// A reply's buttons say so, and nothing else about them changes.
				const flipped = names(draw([{ ...one, isReply: !one.isReply }]).chunks[0]);
				for (const [at, name] of own.entries()) {
					const [plain, reply] = one.isReply ? [flipped[at], name] : [name, flipped[at]];
					expect(reply).not.toBe(plain);
					expect(reply.startsWith(plain)).toBe(true);
				}
			}
		}),
		{ numRuns: 100 }
	);
});

test('an empty queue says so, a queue still loading does not, and neither shows a row', () => {
	const emptyNote = /class="queue-empty[^"]*">\s*\S/;
	fc.assert(
		fc.property(rows, (pending) => {
			reset();
			expect(emptyNote.test(draw(pending).body)).toBe(false);
		}),
		{ numRuns: 100 }
	);
	const empty = draw([]);
	const loading = draw(undefined);
	expect([empty.chunks.length, loading.chunks.length]).toEqual([0, 0]);
	expect(emptyNote.test(empty.body)).toBe(true);
	expect(emptyNote.test(loading.body)).toBe(false);
});

test('a delete or ban is posted only for the row being confirmed', () => {
	fc.assert(
		fc.property(rows, fc.nat(), fc.constantFrom('delete', 'ban'), (pending, pick, kind) => {
			reset();
			const chosen = pending[pick % pending.length];
			queue.state.confirming = { id: chosen.id, kind };
			const { chunks } = draw(pending);
			for (const [index, one] of pending.entries()) {
				const expected = one.id === chosen.id ? [[kind === 'delete' ? '?/del' : '?/ban', one.id]] : [['?/approve', one.id], ['?/reject', one.id]];
				expect(posts(chunks[index])).toEqual(expected);
			}
		}),
		{ numRuns: 100 }
	);
});

test('a decision locks its row at once, removes it when it succeeds, and brings it back when it fails', async () => {
	await fc.assert(
		fc.asyncProperty(rows, fc.nat(), fc.constantFrom('approve', 'reject'), fc.constantFrom('success', 'failure', 'error'), fc.integer({ min: 0, max: 1000 }), async (pending, pick, kind, outcome, delay) => {
			vi.useFakeTimers();
			reset();
			const at = pick % pending.length;
			const chosen = pending[at];
			const before = draw(pending).chunks;
			const locked = (chunk: string) => (chunk.match(/<button\b[^>]*class="row-action[^>]*\bdisabled\b/g) ?? []).length;
			expect(before.map(locked)).toEqual(pending.map(() => 0));

			// What the row's own form submits: approve then reject, row by row.
			const submit = queue.enhanced[at * 2 + (kind === 'approve' ? 0 : 1)] as () => (answer: unknown) => Promise<void>;
			const answer = submit();
			expect(draw(pending).chunks.map(locked)).toEqual(pending.map((_, index) => (index === at ? 2 : 0)));
			// The row shows the decision that was made.
			expect(draw(pending).chunks.map((chunk) => /\bflash-(approve|reject)\b/.exec(chunk)?.[1])).toEqual(pending.map((_, index) => (index === at ? kind : undefined)));

			await vi.advanceTimersByTimeAsync(delay);
			const update = vi.fn(async () => {});
			await answer({ result: { type: outcome }, update });
			await vi.runAllTimersAsync();

			// The page refreshes from the server either way.
			expect(update).toHaveBeenCalledTimes(1);
			const after = draw(pending).chunks;
			const remaining = outcome === 'success' ? pending.filter((one) => one.id !== chosen.id) : pending;
			expect(after.map((chunk) => posts(chunk)[0][1])).toEqual(remaining.map((one) => one.id));
			expect(after.map(locked)).toEqual(remaining.map(() => 0));
			vi.useRealTimers();
		}),
		{ numRuns: 100 }
	);
});

test('the outcome of a decision is announced, a failure as an alert and a success as a status', () => {
	fc.assert(
		fc.property(rows, fc.array(word, { minLength: 2, maxLength: 6 }).map((words) => words.join(' ')), fc.constantFrom('error', 'success'), (pending, message, field) => {
			reset();
			const { body } = draw(pending, { [field]: message });
			const role = field === 'error' ? 'alert' : 'status';
			expect(visibleText(new RegExp(`<div[^>]*role="${role}"[^>]*>([\\s\\S]*?)</div>`).exec(body)![1]).trim()).toBe(message);
		})
	);
});
