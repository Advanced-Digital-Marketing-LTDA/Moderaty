import fc from 'fast-check';
import { expect, test } from 'vitest';

import { load } from './+page.server';

test('only a signed-out visitor stays on the sign-in page', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.record({ id: fc.uuid() }), { nil: null }), async (user) => {
			const result = await Promise.resolve()
				.then(() => load({ locals: { user } } as never))
				.catch((thrown: unknown) => thrown);
			expect(result).toEqual(user ? expect.objectContaining({ status: 302, location: '/dashboard' }) : {});
		})
	);
});
