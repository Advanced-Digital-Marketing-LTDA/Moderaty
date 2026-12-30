// I12: the queue and rules pages announce the outcome of an action.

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
