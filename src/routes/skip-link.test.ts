import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import SkipLink from '$lib/components/landing/SkipLink.svelte';

test('the skip link points at the default main target', () => {
	expect(render(SkipLink).body).toContain('href="#main-content"');
});

test('the skip link accepts another target', () => {
	expect(render(SkipLink, { props: { target: 'blog-content' } }).body).toContain('href="#blog-content"');
});
