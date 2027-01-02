import fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';

import Page from './+page.svelte';

const dataArb = fc.record({
	user: fc.record({
		displayName: fc.stringMatching(/^[A-Za-z&<]{3,10} [A-Za-z&<]{3,10}$/),
		email: fc.emailAddress()
	}),
	channelCount: fc.integer({ min: 0, max: 5000 }),
	maintenance: fc.boolean(),
	orgRole: fc.constantFrom('owner', 'admin', 'member', null)
});

test('the page offers deletion only when up, and the button stays locked until confirmed', () => {
	fc.assert(
		fc.property(dataArb, fc.boolean(), (data, confirmed) => {
			const page = (initialArmed: boolean) =>
				render(Page, {
					props: {
						data: data.maintenance ? { ...data, user: null } : data,
						form: null,
						initialConfirmed: confirmed,
						initialArmed
					} as never
				}).body;
			const body = page(false);

			if (data.maintenance) {
				expect(body).toContain('role="alert"');
				expect(body).not.toContain('<form');
			} else {
				// Whatever a name or address holds, it is shown as text and never as markup.
				const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
				for (const shown of [data.user.displayName, data.user.email, String(data.channelCount)]) expect(body).toContain(escaped(shown));
				expect(body).toMatch(/<form[^>]*method="POST"[^>]*action="\/logout"/);
				expect(body).toMatch(/<form[^>]*method="POST"[^>]*action="\?\/deleteAccount"/);
				expect(body).toMatch(/<input[^>]*name="confirm"/);
				const button = (html: string) => html.match(/<button[^>]*delete-btn[^>]*>([\s\S]*?)<\/button>/)!;
				const [tag, label] = button(body);
				expect(tag.split('>')[0].includes('disabled')).toBe(!confirmed);
				// A first click arms the button, which changes what it says before anything is sent.
				if (confirmed) expect(button(page(true))[1]).not.toBe(label);
			}
		})
	);
});
