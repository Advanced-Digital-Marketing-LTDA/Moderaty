// What the audit log page lets an owner see and do, for any page of data.
import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import { visibleText, withoutHtmlComments } from '../../../../blogs/article-text';

import Page from './+page.svelte';

const word = fc.stringMatching(/^[a-z]{3,10}$/);
const phrase = fc.array(word, { minLength: 1, maxLength: 4 }).map((words) => words.join(' '));
// Shaped like YouTube comment ids.
const commentId = fc.stringMatching(/^Ug[A-Za-z0-9]{8}$/);

const entry = fc.record({
	commentId,
	action: fc.constantFrom('hold', 'reject', 'ban', 'delete', 'approve', 'queue', 'dry-run', 'restore'),
	reason: phrase.map((text) => `why ${text}`),
	actor: fc.constantFrom('system', 'user'),
	text: fc.option(phrase.map((text) => `said ${text}`)),
	authorHandle: fc.option(fc.stringMatching(/^[a-z]{5,10}\.[a-z]{3}$/)),
	createdAt: fc.constant('2026-01-01T00:00:00.000Z'),
	undoable: fc.constantFrom('full', 'comment-only', null),
	isReply: fc.boolean()
});
const entries = (minLength: number) => fc.uniqueArray(entry, { selector: (one) => one.commentId, minLength, maxLength: 4 });

function draw(data: Record<string, unknown>, form: unknown = null) {
	return withoutHtmlComments(render(Page, {
		props: {
			data: { ch: { id: 'UC1', title: 'Ch' }, entries: [], recovery: [], dispatches: [], canRecover: false, nextCursor: null, hasPrev: false, ...data },
			form
		} as never
	}).body);
}

const all = (pattern: RegExp, html: string) => [...html.matchAll(pattern)].map((match) => match[1]);
const tableRows = (html: string) => (/<tbody[^>]*>([\s\S]*)<\/tbody>/.exec(html)?.[1] ?? '').split(/<tr\b/).slice(1);
const cell = (row: string, label: string) => new RegExp(`<td[^>]*data-label="${label}"[^>]*>([\\s\\S]*?)</td>`).exec(row)![1];
const forms = (html: string) =>
	[...html.matchAll(/<form\b[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/form>/g)].map(([, action, inner]) => ({
		action,
		inner,
		fields: Object.fromEntries([...inner.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((match) => [match[1], match[2]])),
		name: /<button[^>]*aria-label="([^"]*)"/.exec(inner)?.[1]
	}));

test('each entry is one row with its own comment, handle, reason and reply mark, and an Undo only when one is offered', () => {
	fc.assert(
		fc.property(entries(0), (list) => {
			const body = draw({ entries: list.map((one, id) => ({ ...one, id })) });
			const rows = tableRows(body);
			expect(rows).toHaveLength(list.length);
			list.forEach((one, index) => {
				const row = rows[index];
				const comment = cell(row, 'Comment');
				expect(comment).toContain(one.commentId);
				expect(visibleText(comment).includes(one.text ?? 'said')).toBe(one.text !== null);
				expect(comment.includes('data-reply="true"')).toBe(one.isReply);
				expect(visibleText(cell(row, 'Handle')).trim()).toBe(one.authorHandle ?? '—');
				expect(visibleText(cell(row, 'Reason')).trim()).toBe(one.reason);
				const undo = forms(row);
				expect(undo.map(({ action, fields }) => ({ action, fields }))).toEqual(one.undoable ? [{ action: '?/undo', fields: { commentId: one.commentId } }] : []);
				for (const { name } of undo) expect(name).toContain(one.commentId);
			});
			// Handles can be erased at any time, an empty log included.
			const erase = forms(body).filter((form) => form.action === '?/eraseHandles');
			expect(erase).toHaveLength(1);
			expect(erase[0].name).toBeTruthy();
		})
	);
});

test('the page links to exactly the neighbouring pages it was given', () => {
	const href = word.map((tail) => `/channels/UC1/log?at=${tail}`);
	fc.assert(
		fc.property(
			entries(1),
			fc.boolean(),
			fc.option(fc.tuple(fc.date({ min: new Date(0), max: new Date('2100-01-01'), noInvalidDate: true }), fc.nat()).map(([date, id]) => `${date.toISOString()}|${id}`)),
			fc.record({ firstDispatchHref: fc.option(href), nextDispatchHref: fc.option(href), firstRecoveryHref: fc.option(href), nextRecoveryHref: fc.option(href) }),
			(list, hasPrev, nextCursor, pending) => {
				const links = all(/<a\b[^>]*href="([^"]*)"/g, draw({ entries: list.map((one, id) => ({ ...one, id })), hasPrev, nextCursor, ...pending }));
				expect(links).toEqual([
					...[pending.firstDispatchHref, pending.nextDispatchHref, pending.firstRecoveryHref, pending.nextRecoveryHref, hasPrev ? '/channels/UC1/log' : null].filter((link) => link !== null),
					...(nextCursor ? [`/channels/UC1/log?before=${encodeURIComponent(nextCursor)}`] : [])
				]);
			}
		)
	);
});

test('blocked comments are all shown, and only an owner gets a confirmed restore for exactly that claim', () => {
	const claim = fc.record({ id: commentId, text: phrase.map((text) => `claim ${text}`), restoreIntentId: fc.option(fc.nat()) });
	const dispatch = fc.record({ id: commentId, text: phrase.map((text) => `sent ${text}`), state: fc.constantFrom('in_flight', 'uncertain') });
	const byId = <T extends { id: string }>(arbitrary: fc.Arbitrary<T>) => fc.uniqueArray(arbitrary, { selector: (one) => one.id, maxLength: 3 });
	fc.assert(
		fc.property(byId(claim), byId(dispatch), fc.boolean(), (recovery, dispatches, canRecover) => {
			const body = draw({ recovery, dispatches, canRecover });
			for (const { text } of [...recovery, ...dispatches]) expect(visibleText(body)).toContain(text);
			const restores = forms(body).filter((form) => form.action === '?/recoverRestore');
			expect(restores.map((form) => form.fields)).toEqual(
				canRecover ? recovery.map((one) => ({ commentId: one.id, expectedIntentId: String(one.restoreIntentId ?? '') })) : []
			);
			restores.forEach((form, index) => {
				expect(form.inner).toMatch(/<input type="checkbox" name="confirmRestore" value="yes" required/);
				expect(form.name).toContain(recovery[index].id);
			});
			// Nothing on the page acts on a write that is still pending.
			for (const form of forms(body)) expect(dispatches.map((one) => one.id).filter((id) => !recovery.some((one) => one.id === id))).not.toContain(form.fields.commentId);
		})
	);
});

test('a pending write says whether to wait or to get help', () => {
	fc.assert(
		fc.property(commentId, phrase, (id, text) => {
			const [waiting, unknown] = ['in_flight', 'uncertain'].map((state) => {
				const body = draw({ dispatches: [{ id, text, state }], canRecover: true });
				// Even an owner gets no restore form while a write is unsettled.
				expect(forms(body).map((form) => form.action)).not.toContain('?/recoverRestore');
				return visibleText(/<p class="error-box[^"]*" role="alert">([\s\S]*?)<\/p>/.exec(body)![1]);
			});
			expect(waiting).not.toBe(unknown);
		})
	);
});

test('the outcome of an action is announced, a failure as an alert and a success as a status', () => {
	fc.assert(
		fc.property(phrase.map((text) => `outcome ${text}`), fc.constantFrom(['error', 'alert'], ['success', 'status']), (message, [key, role]) => {
			const body = draw({}, { [key]: message });
			expect(visibleText(new RegExp(`<p[^>]*role="${role}"[^>]*>([\\s\\S]*?)</p>`).exec(body)![1]).trim()).toBe(message);
		})
	);
});
