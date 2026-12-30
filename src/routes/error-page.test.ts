import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';

const page = vi.hoisted(() => ({ status: 500, error: null as { message?: string; supportReference?: string } | null }));
vi.mock('$app/state', () => ({ page }));

import ErrorPage from './+error.svelte';

test('an error with a support reference shows the reference and withholds the message', () => {
	fc.assert(
		fc.property(fc.integer({ min: 400, max: 599 }), fc.uuid(), fc.uuid(), fc.boolean(), (status, message, reference, supported) => {
			page.status = status;
			page.error = { message: `<b>${message}</b>`, ...(supported ? { supportReference: reference } : {}) };
			const { body } = render(ErrorPage);
			expect(body).toContain('role="alert"');
			expect(body).toContain(String(status));
			expect(body.includes(message)).toBe(!supported);
			expect(body.includes(reference)).toBe(supported);
			// A message is text, never markup.
			expect(body).not.toContain('<b>');
		})
	);
});
