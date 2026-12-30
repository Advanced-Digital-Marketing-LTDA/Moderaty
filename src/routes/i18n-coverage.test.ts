// MOD-11 — the locale contract: only surfaces whose user-facing copy is
// fully translated for every supported locale may offer the selector and
// resolve the stored preference.

import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { expect, test } from 'vitest';

import { BILINGUAL_PATHS, isBilingualPath } from '$lib/i18n/locale';

const page = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const path = fc
	.array(fc.stringMatching(/^[a-z0-9-]{1,12}$/), { maxLength: 4 })
	.map((segments) => `/${segments.join('/')}`);

test('the bilingual allowlist covers exactly the fully translated account pages', () => {
	const listed = fc.constantFrom(...BILINGUAL_PATHS);
	fc.assert(
		fc.property(fc.oneof(path, listed), fc.boolean(), (pathname, trailingSlash) => {
			// A stray trailing slash must not silently flip a bilingual page English.
			const asked = trailingSlash && pathname !== '/' ? `${pathname}/` : pathname;
			expect(isBilingualPath(asked)).toBe(BILINGUAL_PATHS.has(pathname));
		})
	);
	// The consent flow is English-only: its legally operative sentence is logged verbatim.
	expect(isBilingualPath('/consent')).toBe(false);
});

test('the root layout keeps html lang in sync on client-side navigation', () => {
	// hooks.server.ts only rewrites lang on a full page load: after soft
	// navigation away from a bilingual page the attribute must still
	// describe the rendered surface (cubic, PR #142).
	expect(page('./+layout.svelte')).toContain('document.documentElement.lang');
});
