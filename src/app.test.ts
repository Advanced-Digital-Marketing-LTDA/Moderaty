import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

describe('app shell', () => {
	test('app.html does not publish developer comments on every page', () => {
		const html = readFileSync(new URL('./app.html', import.meta.url), 'utf8');
		expect(html).not.toMatch(/<!--[\s\S]*?-->/);
	});

	test('app.html leaves the <title> to the rendered head so pages never get a second one', () => {
		// MSG-4: a shell title after %sveltekit.head% doubled every route's
		// title. The default lives in the root layout, where Svelte keeps only
		// the deepest route's title.
		const html = readFileSync(new URL('./app.html', import.meta.url), 'utf8');
		expect(html.indexOf('%sveltekit.head%')).toBeGreaterThanOrEqual(0);
		expect(html).not.toMatch(/<title[\s>]/);

		// Every page still gets a document title: the root layout's head
		// carries the default, which a route's own title replaces.
		const layout = readFileSync(new URL('./routes/+layout.svelte', import.meta.url), 'utf8');
		const head = layout.slice(layout.indexOf('<svelte:head>'), layout.indexOf('</svelte:head>'));
		expect(head.length).toBeGreaterThan(0);
		expect(head.match(/<title[\s>]/g)).toHaveLength(1);
		expect(head).toMatch(/<title>[^<{]+<\/title>/);
	});

	test('.gitignore ignores installed .agents tooling copies', () => {
		// `.agents/` holds installed skill copies and hook state (the Reasonix /
		// superpowers installs) — none of it is repo content, so the ignore rule
		// is pinned. (The maintainer deliberately untracked skills-src in
		// 189d985; the earlier exception test was retired with it.)
		const gitignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
		expect(gitignore.indexOf('.agents/*')).toBeGreaterThanOrEqual(0);
	});
});
