// I12: the queue and rules pages announce the outcome of an action, and the
// queue never overstates a hold or destroys a comment in one click.

import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';

import RulesPage from '../rules/+page.svelte';
import QueuePage from './+page.svelte';

const message = fc.stringMatching(/^[A-Za-z0-9]{8,32}$/);
const outcome = fc.option(message, { nil: undefined });

const queue = (form: unknown) => render(QueuePage, { props: { data: { pending: [] }, form } as never }).body;
const rules = (form: unknown) => render(RulesPage, { props: { data: { rs: [], handles: [] }, form } as never }).body;

/** The text of every element carrying the given live-region role. */
const announced = (body: string, role: 'alert' | 'status') =>
	[...body.matchAll(new RegExp(`<div[^>]*role="${role}"[^>]*>([^<]*)</div>`, 'g'))].map((match) => match[1]);

test('a failed action is announced as an alert, and only when there is one', () => {
	fc.assert(
		fc.property(outcome, (error) => {
			const expected = error === undefined ? [] : [error];
			const form = error === undefined ? null : { error };
			expect(announced(queue(form), 'alert')).toEqual(expected);
			expect(announced(rules(form), 'alert')).toEqual(expected);
		})
	);
});

test('a successful queue action is announced as a status, and only when there is one', () => {
	fc.assert(
		fc.property(outcome, (success) => {
			const form = success === undefined ? null : { success };
			expect(announced(queue(form), 'status')).toEqual(success === undefined ? [] : [success]);
		})
	);
});

const row = fc.record({
	// Shaped like YouTube comment ids, which all start with "Ug".
	id: message.map((tail) => `Ug${tail}`),
	text: message,
	publishedAt: fc.date({ min: new Date('2020-01-01'), max: new Date('2030-01-01'), noInvalidDate: true }).map((date) => date.toISOString()),
	holdState: fc.constantFrom('completed', 'pending', null)
});
const rows = fc.uniqueArray(row, { selector: (comment) => comment.id, minLength: 1, maxLength: 4 });
const pendingQueue = (pending: unknown) => render(QueuePage, { props: { data: { pending }, form: null } as never }).body;

test('no row can delete or ban before the confirmation step', () => {
	fc.assert(
		fc.property(rows, (pending) => {
			const body = pendingQueue(pending);
			expect(body.match(/action="\?\/approve"/g)).toHaveLength(pending.length);
			expect(body).not.toMatch(/action="\?\/(?:del|ban)"/);
		})
	);
});

test('a row reads as held only once YouTube confirmed the hold', () => {
	fc.assert(
		fc.property(row, (comment) => {
			const status = (holdState: string | null) =>
				pendingQueue([{ ...comment, holdState }]).match(/<p class="hold-state[^>]*>([^<]*)</)?.[1];
			expect(status('completed')).toBeDefined();
			expect(status('completed')).not.toContain('may still be public');
			expect(status('pending')).toContain('may still be public');
			expect(status(null)).toBe(status('pending'));
		})
	);
});
