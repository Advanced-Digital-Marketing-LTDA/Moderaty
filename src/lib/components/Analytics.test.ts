import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { withoutHtmlComments } from '../../routes/blogs/article-text';
import Analytics from './Analytics.svelte';

const state = vi.hoisted(() => ({ page: { url: new URL('https://moderaty.example/') } }));
const navigation = vi.hoisted(() => ({ callback: undefined as undefined | ((event: { to: { url: URL } | null; willUnload: boolean; cancel: () => void }) => void) }));
vi.mock('$app/navigation', () => ({ beforeNavigate: (callback: typeof navigation.callback) => { navigation.callback = callback; } }));
vi.mock('$app/state', () => state);

const path = fc.oneof(
	fc.constantFrom('/', '/pricing', '/privacy', '/blogs/', '/login', '/account', '/consent?state=secret', '/contact/verify?token=secret', '/invite/secret'),
	fc.webPath().map((text) => `/${text.replace(/^\/+/, '')}`)
);

test('the server render adds no collector to any page, and navigating anywhere is never blocked or redirected', () => {
	fc.assert(
		fc.property(path, path, fc.boolean(), (from, to, leaves) => {
			state.page.url = new URL(from, 'https://moderaty.example');
			navigation.callback = undefined;
			const { body, head } = render(Analytics);
			// Nothing at all: no tracking element, identifier or failure notice.
			expect(withoutHtmlComments(body + head).trim()).toBe('');
			const cancel = vi.fn();
			const event = { to: leaves ? null : { url: new URL(to, 'https://moderaty.example') }, willUnload: leaves, cancel };
			expect(navigation.callback).toBeTypeOf('function');
			navigation.callback!(event);
			expect(cancel).not.toHaveBeenCalled();
		})
	);
});
