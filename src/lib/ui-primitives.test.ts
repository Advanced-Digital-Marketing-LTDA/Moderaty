import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';

import { visibleText } from '../routes/blogs/article-text';
import SharpCheckbox from './SharpCheckbox.svelte';
import Ticker from './Ticker.svelte';

test('a counter is server-rendered at its target, rounded to a whole number', () => {
	fc.assert(
		fc.property(fc.oneof(fc.double({ min: -1e9, max: 1e9, noNaN: true }), fc.integer(), fc.constantFrom(0.5, 1.5, -0.5)), (value) => {
			const shown = /<span[^>]*>([^<]*)<\/span>/.exec(render(Ticker, { props: { value } }).body)![1];
			expect(shown).toBe(String(Math.round(value)));
		})
	);
});

/** Text that survives HTML escaping unchanged. */
const words = fc.stringMatching(/^[A-Za-z0-9 ]{1,20}$/).filter((text) => text.trim() !== '');

test('a checkbox is always named, by its visible label or else an accessible one, and refuses to render with neither', () => {
	const props = fc.record({
		label: fc.oneof(fc.constant(''), words),
		ariaLabel: fc.oneof(fc.constant(''), words),
		checked: fc.boolean(),
		disabled: fc.boolean(),
		required: fc.boolean()
	});
	fc.assert(
		fc.property(props, (given) => {
			// The component only runs when the body is read.
			const draw = () => render(SharpCheckbox, { props: given }).body;
			if (!given.label && !given.ariaLabel) {
				expect(draw).toThrow(/label/);
			} else {
				const body = draw();
				const input = /<input[^>]*>/.exec(body)![0];
				expect(input).toContain('type="checkbox"');
				for (const flag of ['checked', 'disabled', 'required'] as const) {
					expect(new RegExp(`\\s${flag}(=""|[\\s/>])`).test(input)).toBe(given[flag]);
				}
				const visible = visibleText(body);
				if (given.label) expect(visible).toContain(given.label);
				else expect(input).toContain(`aria-label="${given.ariaLabel}"`);
			}
		})
	);
});
