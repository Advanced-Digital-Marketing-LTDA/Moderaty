import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';
import { afterEach, describe, expect, it, vi } from 'vitest';

// sveltekit.options.js reads process.env.MODERATY_ADAPTER at import time. Each
// dynamic import below gets its own query string so vite-node evaluates the
// module fresh instead of serving a cached copy evaluated under a previous
// env.
async function loadConfig(label: string) {
	const mod = await import('./sveltekit.options.js?role=' + label);
	return mod.default;
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('sveltekit.options.js adapter selection', () => {
	it('defaults to the Netlify adapter when MODERATY_ADAPTER is unset (existing Netlify builds unchanged)', async () => {
		// Genuinely UNSET, not stubbed to '' — a regression that only treats
		// '' as Netlify but mishandles undefined must fail this test
		// (coderabbit).
		const original = process.env.MODERATY_ADAPTER;
		delete process.env.MODERATY_ADAPTER;
		try {
			const config = await loadConfig('netlify-default');
			expect(config.adapter.name).toBe('@sveltejs/adapter-netlify');
		} finally {
			if (original === undefined) delete process.env.MODERATY_ADAPTER;
			else process.env.MODERATY_ADAPTER = original;
		}
	});

	it('selects the node adapter when MODERATY_ADAPTER=node (Coolify Docker build)', async () => {
		vi.stubEnv('MODERATY_ADAPTER', 'node');
		const config = await loadConfig('coolify-node');
		expect(config.adapter.name).toBe('@sveltejs/adapter-node');
	});

	it('fails loudly on any other value — a build must never silently pick a target', async () => {
		vi.stubEnv('MODERATY_ADAPTER', 'vercel');
		await expect(loadConfig('unrecognized')).rejects.toThrow(/Unknown MODERATY_ADAPTER=vercel/);
	});

	it('keeps $lib resolving to src/lib through the alias option', async () => {
		vi.stubEnv('MODERATY_ADAPTER', 'node');
		const config = await loadConfig('alias-lib');
		expect(config.alias).toEqual({ $lib: 'src/lib' });
	});
});

describe('published component comments', () => {
	it.each(['server', 'client'] as const)('omits shared developer notes from the %s output', async (generate) => {
		const config = await loadConfig(`comments-${generate}`);
		const filename = new URL('./src/lib/components/landing/Reveal.svelte', import.meta.url);
		const { js } = compile(readFileSync(filename, 'utf8'), {
			...config.compilerOptions,
			runes: config.compilerOptions.runes({ filename: filename.pathname }),
			filename: filename.pathname,
			generate,
			dev: false
		});
		expect(js.code).not.toContain('Scroll reveal: fade');
		expect(js.code).not.toContain('optional stagger');
		expect(js.code).toContain('reveal');
	});
});

describe('vite.config.ts wiring', () => {
	// Kit 3 only honours these options if vite.config.ts hands them to sveltekit(); the
	// tests above import the options module directly and would not notice if it did not.
	it('passes sveltekit.options.js to the sveltekit() plugin', async () => {
		vi.stubEnv('MODERATY_ADAPTER', 'node');
		vi.resetModules();
		const { default: viteConfig } = await import('./vite.config.ts?role=wiring');
		// sveltekit() returns a promise of plugins.
		const registered = await Promise.all([(viteConfig as { plugins?: unknown[] }).plugins ?? []].flat(Infinity));
		type ResolvedOptions = { adapter: { name: string }; alias: Record<string, string>; compilerOptions: { preserveComments: boolean } };
		const plugins = registered.flat(Infinity) as { name?: string; api?: { options: ResolvedOptions } }[];
		const options = plugins.find((plugin) => plugin?.name === 'vite-plugin-sveltekit-setup')?.api?.options;
		expect(options, 'the SvelteKit setup plugin is registered').toBeDefined();
		expect(options!.adapter.name).toBe('@sveltejs/adapter-node');
		expect(options!.alias).toEqual({ $lib: 'src/lib' });
		expect(options!.compilerOptions.preserveComments).toBe(false);
	});
});

describe('sveltekit.options.js Content-Security-Policy', () => {
	it('sends the full policy report-only, with nonces, and reports to the CSP endpoint', async () => {
		const mod = await import('./sveltekit.options.js?role=csp');
		const { csp } = mod.default as { csp: { mode: string; directives?: unknown; reportOnly: Record<string, string[]> } };
		expect(csp.mode).toBe('auto');
		// Nothing enforced here: the hook's frame-ancestors header is the only
		// enforced CSP, and an enforced SvelteKit policy would be overwritten by it.
		expect(csp.directives).toBeUndefined();
		expect(csp.reportOnly).toEqual({
			'default-src': ['self'],
			'script-src': ['self'],
			'style-src': ['self', 'unsafe-inline'],
			'img-src': ['self', 'data:', 'https://i.ytimg.com', 'https://yt3.ggpht.com'],
			'font-src': ['self'],
			'connect-src': ['self'],
			'form-action': ['self', 'https://accounts.google.com', 'https://checkout.stripe.com', 'https://billing.stripe.com'],
			'frame-ancestors': ['none'],
			'base-uri': ['self'],
			'object-src': ['none'],
			'report-uri': ['/api/csp-report']
		});
		expect(mod.CSP_REPORT_PATH).toBe('/api/csp-report');
		expect(readFileSync('src/routes/api/csp-report/+server.ts', 'utf8')).toContain('export const POST');
	});
});

describe('sveltekit.options.js content security policy', () => {
	it('lets the comment finder show every YouTube image host it accepts', async () => {
		const { AVATAR_HOST, THUMBNAIL_HOST } = await import('./src/lib/server/commentSearch');
		const config = await loadConfig('csp-images');
		const imgSrc: string[] = config.csp.reportOnly['img-src'];
		for (const host of [THUMBNAIL_HOST, AVATAR_HOST]) expect(imgSrc).toContain(`https://${host}`);
	});
});
