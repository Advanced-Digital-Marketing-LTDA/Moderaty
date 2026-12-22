import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import CommentPile from './CommentPile.svelte';

const slips = (count: number) => render(CommentPile, { props: { count } }).body.match(/<g /g)?.length ?? 0;

test('the pile has one slip per pending comment and stops at 55', () => {
	for (const count of [1, 2, 6, 54, 55]) expect(slips(count)).toBe(count);
	expect(slips(56)).toBe(55);
	expect(slips(5000)).toBe(55);
});

test('an empty queue has no slips', () => {
	expect(slips(0)).toBe(0);
});
