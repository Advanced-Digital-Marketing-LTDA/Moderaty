import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { GUIDES_INDEX } from '$lib/blogs/guides-index';
import { PUBLIC_BLOG_ROUTE_IDS, llmsTxt, sitemapXml } from '$lib/server/siteIndex';

const env = vi.hoisted(() => ({ APP_URL: 'https://preview.example' }));
vi.mock('$env/dynamic/private', () => ({ env }));

const guides = import.meta.glob('./**/+page.svelte', { eager: true, import: 'default' });
const draw = (path: string, siteOrigin: string) => {
	const file = `.${path.slice('/guides'.length)}+page.svelte`;
	return render(guides[file] as never, { props: { data: { locale: 'en', canonical: null, siteOrigin } } as never }).body;
};
const hrefs = (markup: string) => [...markup.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
const breadcrumb = (body: string) => body.split('aria-label="Breadcrumb"')[1]?.split('</nav>')[0] ?? '';

test('the guides index and its guides link to each other, and all are public', () => {
	const paths = Object.keys(guides).map((file) => `/guides${file.slice(1).replace('+page.svelte', '')}`);
	expect(paths).toContain(GUIDES_INDEX.path);
	fc.assert(
		fc.property(fc.domain(), (host) => {
			env.APP_URL = `https://${host}`;
			const sitemap = sitemapXml();
			const llms = llmsTxt();
			for (const path of paths) {
				expect(sitemap).toContain(`<loc>${env.APP_URL}${path}</loc>`);
				expect(llms).toContain(`](${env.APP_URL}${path})`);
				expect(PUBLIC_BLOG_ROUTE_IDS).toContain(path.slice(0, -1));
				if (path !== GUIDES_INDEX.path) expect(hrefs(breadcrumb(draw(path, env.APP_URL))), path).toContain(GUIDES_INDEX.path);
			}
		}),
		{ numRuns: 100 }
	);
	const listed = hrefs(draw(GUIDES_INDEX.path, env.APP_URL)).filter((href) => href.startsWith('/guides/') && href !== GUIDES_INDEX.path);
	expect(listed.length).toBeGreaterThan(0);
	for (const href of listed) expect(paths).toContain(href);
});
