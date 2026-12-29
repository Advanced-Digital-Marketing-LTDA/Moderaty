import { expect, test, vi } from 'vitest';
import { render } from 'svelte/server';
import { EXAMPLE_COMMENTS, EXAMPLE_RULES } from '$lib/tools/rule-tester-content';
import RuleTester from './+page.svelte';

vi.mock('$lib/tools/ruleTester.worker?worker', () => ({ default: class {} }));

test('every rule and comment field has its own accessible name', () => {
	const { body } = render(RuleTester, { props: { data: { locale: 'en' as const, canonical: null, siteOrigin: 'https://moderaty.example' } } });
	const names = [...body.matchAll(/<label for="(?:type|action|pattern|comment)-\d+"[^>]*>(.*?)<\/label>/gs)].map(([, html]) =>
		html.replace(/<!--.*?-->|<[^>]+>/gs, '').replace(/\s+/g, ' ').trim()
	);

	expect(names).toHaveLength(EXAMPLE_RULES.length * 3 + EXAMPLE_COMMENTS.length);
	expect(new Set(names).size).toBe(names.length);
});
