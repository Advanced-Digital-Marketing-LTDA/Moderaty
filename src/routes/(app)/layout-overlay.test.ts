import * as fc from 'fast-check';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';

vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/dashboard') } }));

import Layout from './+layout.svelte';

const name = fc.stringMatching(/^[A-Z][a-z]{2,10}$/);
const orgs = fc.uniqueArray(fc.record({ orgId: fc.stringMatching(/^org-[a-z]{1,5}$/), name }), { selector: (org) => org.orgId, maxLength: 4 });
const shell = fc.record({
	maintenance: fc.boolean(),
	user: fc.option(fc.record({ id: fc.uuid(), displayName: name, at: fc.nat(3) })),
	orgs
});

test('an outage replaces the page with an alert and offers nothing that writes; otherwise the page and account controls show', () => {
	fc.assert(
		fc.property(shell, fc.uuid(), ({ maintenance, user, orgs }, marker) => {
			const current = user && { ...user, orgId: orgs[user.at % (orgs.length || 1)]?.orgId ?? 'none' };
			const children = createRawSnippet(() => ({ render: () => `<p>${marker}</p>` }));
			// `as never`: the generated LayoutData type does not model the outage payload.
			const { body } = render(Layout, { props: { data: { maintenance, user: current, orgs }, children } as never });

			expect(body.includes(marker)).toBe(!maintenance);
			expect(body.includes('role="alert"')).toBe(maintenance);
			const signedIn = !maintenance && current !== null;
			expect(body.includes('action="/logout"')).toBe(signedIn);
			if (current) expect(body.includes(current.displayName)).toBe(signedIn);

			// A team is switched only by someone who has another to switch to.
			const switcher = signedIn && orgs.length > 1;
			expect(body.includes('action="/org/switch"')).toBe(switcher);
			const options = [...body.matchAll(/<option value="([^"]*)"([^>]*)>/g)];
			expect(options.map(([, value]) => value)).toEqual(switcher ? orgs.map((org) => org.orgId) : []);
			if (switcher) expect(options.filter(([, , rest]) => /\bselected\b/.test(rest)).map(([, value]) => value)).toEqual([current!.orgId]);
		}),
		{ numRuns: 200 }
	);
});
