import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import CommentPile from './CommentPile.svelte';

const draw = (count: number) => render(CommentPile, { props: { count } }).body;

test('the pile draws one slip per waiting comment, up to 55, the same way every time', () => {
	fc.assert(
		fc.property(fc.oneof(fc.integer({ min: 0, max: 80 }), fc.integer({ min: 0, max: 100_000 }), fc.constantFrom(0, 1, 54, 55, 56)), (count) => {
			const drawn = draw(count);
			expect(drawn.match(/<g /g)?.length ?? 0).toBe(Math.min(count, 55));
			expect(draw(count)).toBe(drawn);
		})
	);
});
