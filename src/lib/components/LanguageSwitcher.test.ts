import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import LanguageSwitcher from './LanguageSwitcher.svelte';

const state = vi.hoisted(() => ({ page: { url: new URL('https://moderaty.example/') }, building: false }));
vi.mock('$app/state', () => ({ page: state.page }));
vi.mock('$app/env', async (original) => ({
	...(await original<object>()),
	get building() {
		return state.building;
	}
}));

const segment = fc.stringMatching(/^[a-z0-9-]{1,8}$/);
const path = fc.array(segment, { maxLength: 3 }).map((parts) => `/${parts.join('/')}`);
const query = fc.array(fc.tuple(segment, segment), { maxLength: 3 }).map((pairs) => (pairs.length ? `?${pairs.map((pair) => pair.join('=')).join('&')}` : ''));
const hash = fc.oneof(fc.constant(''), segment.map((text) => `#${text}`));

test('switching language returns to the same path and query, without the fragment; a prerendered page has no query', () => {
	fc.assert(
		fc.property(path, query, hash, fc.boolean(), fc.constantFrom('en' as const, 'pt-BR' as const), (pathname, search, fragment, building, locale) => {
			state.page.url = new URL(`https://moderaty.example${pathname}${search}${fragment}`);
			state.building = building;
			const { body } = render(LanguageSwitcher, { props: { locale } });
			const returnTo = /name="returnTo" value="([^"]*)"/.exec(body)![1].replaceAll('&amp;', '&');
			expect(returnTo).toBe(building ? pathname : `${pathname}${search}`);
		})
	);
});
