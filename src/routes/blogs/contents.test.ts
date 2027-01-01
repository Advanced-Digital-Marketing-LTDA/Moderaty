import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';

vi.mock('$app/state', () => ({
	page: { data: { locale: 'en', canonical: 'https://moderaty.example/' }, url: new URL('https://moderaty.example/') },
	navigating: { to: null }
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock('$lib/tools/ruleTester.worker?worker', () => ({ default: class {} }));

const sources = import.meta.glob('../**/+page*.svelte', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
// Every page that renders a contents menu, found by what it renders.
const articles = Object.keys(sources).filter((file) => sources[file].includes('<ArticleContents'));
// An article may list these in its contents or leave them out.
const FRONT_AND_BACK_MATTER = ['summary', 'key-takeaways', 'try-it', 'about-the-author'];

test('every contents menu links every section of its article, in reading order, to focusable headings', async () => {
	expect(articles.length).toBeGreaterThan(0);
	const pages = await Promise.all(articles.map(async (file) => [file, (await import(/* @vite-ignore */ file)).default] as const));
	fc.assert(
		fc.property(fc.domain().map((host) => `https://${host}`), (origin) => {
			for (const [file, Page] of pages) {
				const data = { locale: 'en', canonical: `${origin}/`, siteOrigin: origin };
				const { body } = render(Page, { props: { data } as never });
				// Headings a menu can jump to take keyboard focus. A menu label may shorten its heading.
				const targets = [...body.matchAll(/<h([23])\b([^>]*)>/g)]
					.filter(([, , attributes]) => attributes.includes('tabindex="-1"'))
					.map(([, level, attributes]) => ({ level, id: /\bid="([^"]+)"/.exec(attributes)?.[1] ?? '' }));
				expect(new Set(targets.map(({ id }) => id)).size, file).toBe(targets.length);
				// The small-screen list starts closed.
				expect(body, file).not.toMatch(/<details\b[^>]*class="mobile-contents[^>]*\sopen\b/);
				const menus = [...body.matchAll(/<nav\b[^>]*aria-label="On this page"[^>]*>([\s\S]*?)<\/nav>/g)]
					.map(([, menu]) => [...menu.matchAll(/<a\b[^>]*href="#([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map(([, id, label]) => ({ id, label: label.replaceAll('<!---->', '').trim() })));
				expect(menus, file).toHaveLength(2);
				const [rail, disclosure] = menus;
				expect(disclosure, file).toEqual(rail);
				const linked = rail.map(({ id }) => id);
				expect(linked.length, file).toBeGreaterThan(0);
				for (const { label } of rail) expect(label, file).not.toBe('');
				expect(targets.map(({ id }) => id).filter((id) => linked.includes(id)), file).toEqual(linked);
				// Every top-level section is listed; subsections are optional.
				for (const { level, id } of targets) if (level === '2' && !FRONT_AND_BACK_MATTER.includes(id)) expect(linked, file).toContain(id);
			}
		})
	);
});
