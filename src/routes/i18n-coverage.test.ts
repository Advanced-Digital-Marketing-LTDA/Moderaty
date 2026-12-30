// MOD-11 — the locale contract: only surfaces whose user-facing copy is
// fully translated for every supported locale may offer the selector and
// resolve the stored preference.

import { readdirSync, readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { parse } from 'svelte/compiler';
import { render } from 'svelte/server';
import { transpileModule } from 'typescript';
import { expect, test, vi } from 'vitest';

import { isBilingualPath, SUPPORTED_LOCALES } from '$lib/i18n/locale';
import { t } from '$lib/i18n/messages';

// The pages mount LanguageSwitcher, which reads page.url for its return path.
vi.mock('$app/state', () => ({ page: { url: new URL('https://moderaty.example/login') } }));

import AccountDeleted from './account-deleted/+page.svelte';
import Login from './login/+page.svelte';

const page = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

// The pages the render test below proves translated: only these may resolve a locale.
const TRANSLATED = {
	'/login': { Page: Login, title: 'signInTitle' },
	'/account-deleted': { Page: AccountDeleted, title: 'accountDeletedTitle' }
} as const;

// Every route that has a page, so an English-only one can never slip into the allowlist.
const routes = readdirSync(new URL('.', import.meta.url), { recursive: true, encoding: 'utf8' })
	.filter((file) => file.endsWith('+page.svelte'))
	.map((file) => `/${file.split('/').slice(0, -1).filter((part) => !part.startsWith('(')).join('/')}`);

const segment = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
const path = fc.array(segment, { maxLength: 4 }).map((segments) => `/${segments.join('/')}`);

test('only the translated pages are bilingual, with or without a trailing slash', () => {
	fc.assert(
		fc.property(path, segment, fc.boolean(), (unknown, param, trailingSlash) => {
			for (const route of [...routes, unknown]) {
				const pathname = route.replace(/\[\w+\]/g, param);
				// A stray trailing slash must not silently flip a bilingual page English.
				const asked = trailingSlash && pathname !== '/' ? `${pathname}/` : pathname;
				expect(isBilingualPath(asked), asked).toBe(Object.hasOwn(TRANSLATED, pathname));
			}
		})
	);
});

test('each bilingual page renders in the requested locale and offers the selector', () => {
	fc.assert(
		fc.property(
			fc.constantFrom(...Object.values(TRANSLATED)),
			fc.constantFrom(...SUPPORTED_LOCALES),
			({ Page, title }, locale) => {
				const body = render(Page, { props: { data: { locale } } as never }).body;
				expect(body).toContain(t(locale, title));
				expect(body).toContain('action="/api/locale"');
			}
		)
	);
});

test('the root layout keeps html lang in step with the page as the visitor navigates', () => {
	// hooks.server.ts only rewrites lang on a full page load: after soft navigation away from a bilingual
	// page the attribute must still describe the rendered surface (cubic, PR #142).
	// Effects never run on the server, so the layout's script is run here with its own effect captured.
	const source = page('./+layout.svelte');
	const script = parse(source, { modern: true }).instance!.content.body
		.filter((node) => node.type !== 'ImportDeclaration')
		.map((node) => {
			const { start, end } = node as { start?: number; end?: number };
			return source.slice(start, end);
		})
		.join('\n');
	const run = new Function('$props', '$effect', 'document', transpileModule(script, {}).outputText);
	fc.assert(
		fc.property(fc.array(fc.constantFrom(...SUPPORTED_LOCALES), { minLength: 1, maxLength: 6 }), fc.string(), (visited, served) => {
			const data = { locale: visited[0] };
			const document = { documentElement: { lang: served } };
			const effects: (() => void)[] = [];
			run(() => ({ data }), (effect: () => void) => effects.push(effect), document);
			expect(effects.length).toBeGreaterThan(0);
			for (const locale of visited) {
				data.locale = locale;
				for (const effect of effects) effect();
				expect(document.documentElement.lang).toBe(locale);
			}
		})
	);
});
