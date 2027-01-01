import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { compile } from 'svelte/compiler';
import { afterEach, describe, expect, it, vi } from 'vitest';

// sveltekit.options.js reads process.env.MODERATY_ADAPTER at import time, so
// each load resets the module registry and evaluates it under its own env.
// `undefined` leaves a variable genuinely unset, not ''.
async function fresh(target: string | undefined, others: Record<string, string> = {}) {
	vi.unstubAllEnvs();
	vi.resetModules();
	for (const [name, value] of Object.entries(others)) vi.stubEnv(name, value);
	vi.stubEnv('MODERATY_ADAPTER', target);
	expect(process.env.MODERATY_ADAPTER).toBe(target);
}
async function loadConfig(target: string | undefined, others?: Record<string, string>) {
	await fresh(target, others);
	return (await import('./sveltekit.options.js')).default;
}

/** The two supported targets: unset is Netlify, 'node' is the Coolify Docker build. */
const target = fc.constantFrom(undefined, 'node');
// Settings a host or CI might add, none of which may change what gets built.
const others = fc.dictionary(fc.constantFrom('NETLIFY', 'COOLIFY_FQDN', 'CONTEXT', 'DEPLOY_TARGET', 'CI', 'ADAPTER'), fc.stringMatching(/^[a-z0-9.-]{0,10}$/));

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('sveltekit.options.js adapter selection', () => {
	it('defaults to the Netlify adapter when MODERATY_ADAPTER is unset (existing Netlify builds unchanged)', async () => {
		await fc.assert(
			fc.asyncProperty(others, async (env) => {
				expect((await loadConfig(undefined, env)).adapter.name).toBe('@sveltejs/adapter-netlify');
			})
		);
	});

	it('selects the node adapter when MODERATY_ADAPTER=node (Coolify Docker build)', async () => {
		await fc.assert(
			fc.asyncProperty(others, async (env) => {
				expect((await loadConfig('node', env)).adapter.name).toBe('@sveltejs/adapter-node');
			})
		);
	});

	it('fails loudly on any other value — a build must never silently pick a target', async () => {
		const other = fc.oneof(fc.stringMatching(/^[a-zA-Z0-9 _.-]{1,12}$/), fc.constantFrom('Node', 'NODE', 'node ', ' node', 'nodejs', 'netlify', 'vercel')).filter((value) => value !== 'node');
		await fc.assert(
			fc.asyncProperty(other, async (value) => {
				await expect(loadConfig(value)).rejects.toThrow(`Unknown MODERATY_ADAPTER=${value}`);
			})
		);
	});

	it('keeps $lib resolving to src/lib through the alias option', async () => {
		await fc.assert(
			fc.asyncProperty(target, others, async (adapter, env) => {
				expect((await loadConfig(adapter, env)).alias).toEqual({ $lib: 'src/lib' });
			})
		);
	});
});

describe('published component comments', () => {
	const words = (prefix: string) => fc.stringMatching(/^[a-z]{3,10}( [a-z]{3,10}){0,3}$/).map((text) => `${prefix} ${text}`);

	it.each(['server', 'client'] as const)('omits shared developer notes from the %s output', async (generate) => {
		const config = await loadConfig(undefined);
		const build = (source: string, filename: string) =>
			compile(source, { ...config.compilerOptions, runes: config.compilerOptions.runes({ filename }), filename, generate, dev: false }).js.code;
		const reveal = new URL('./src/lib/components/landing/Reveal.svelte', import.meta.url);
		const revealSource = readFileSync(reveal, 'utf8');
		fc.assert(
			fc.property(words('note'), words('note'), words('shown'), (above, inside, shown) => {
				const built = build(`<!-- ${above} -->\n<div><!-- ${inside} --><span>${shown}</span></div>`, '/site/Note.svelte');
				expect(built).not.toContain(above);
				expect(built).not.toContain(inside);
				expect(built).toContain(shown);
				const component = build(revealSource, reveal.pathname);
				expect(component).not.toContain('Scroll reveal: fade');
				expect(component).not.toContain('optional stagger');
				expect(component).toContain('reveal');
			})
		);
	});
});

describe('vite.config.ts wiring', () => {
	// Kit 3 only honours these options if vite.config.ts hands them to sveltekit(); the
	// tests above import the options module directly and would not notice if it did not.
	it('passes sveltekit.options.js to the sveltekit() plugin', async () => {
		type ResolvedOptions = { adapter: { name: string }; alias: Record<string, string>; compilerOptions: { preserveComments: boolean } };
		await fc.assert(
			fc.asyncProperty(target, async (adapter) => {
				await fresh(adapter);
				const { default: viteConfig } = await import('./vite.config.ts');
				// sveltekit() returns a promise of plugins.
				const registered = await Promise.all([(viteConfig as { plugins?: unknown[] }).plugins ?? []].flat(Infinity));
				const plugins = registered.flat(Infinity) as { name?: string; api?: { options: ResolvedOptions } }[];
				const options = plugins.find((plugin) => plugin?.name === 'vite-plugin-sveltekit-setup')?.api?.options;
				expect(options, 'the SvelteKit setup plugin is registered').toBeDefined();
				expect(options!.adapter.name).toBe(adapter === 'node' ? '@sveltejs/adapter-node' : '@sveltejs/adapter-netlify');
				expect(options!.alias).toEqual({ $lib: 'src/lib' });
				expect(options!.compilerOptions.preserveComments).toBe(false);
			})
		);
	});
});

/** Every source a page may use, and the only directives allowed to name it. */
const ALLOWED: Record<string, string[]> = {
	self: ['base-uri', 'connect-src', 'default-src', 'font-src', 'form-action', 'img-src', 'script-src', 'style-src'],
	none: ['frame-ancestors', 'object-src'],
	'unsafe-inline': ['style-src'],
	'data:': ['img-src'],
	'https://i.ytimg.com': ['img-src'],
	'https://yt3.ggpht.com': ['img-src'],
	'https://accounts.google.com': ['form-action'],
	'https://checkout.stripe.com': ['form-action'],
	'https://billing.stripe.com': ['form-action'],
	'/api/csp-report': ['report-uri']
};

describe('sveltekit.options.js Content-Security-Policy', () => {
	it('sends the full policy report-only, with nonces, and reports to the CSP endpoint', async () => {
		await fc.assert(
			fc.asyncProperty(target, others, async (adapter, env) => {
				await fresh(adapter, env);
				const mod = await import('./sveltekit.options.js');
				const { csp } = mod.default as { csp: { mode: string; directives?: unknown; reportOnly: Record<string, string[]> } };
				expect(csp.mode).toBe('auto');
				// Nothing enforced here: the hook's frame-ancestors header is the only
				// enforced CSP, and an enforced SvelteKit policy would be overwritten by it.
				expect(csp.directives).toBeUndefined();
				const named: Record<string, string[]> = {};
				for (const [directive, sources] of Object.entries(csp.reportOnly)) {
					for (const source of sources) {
						named[source] ??= [];
						named[source].push(directive);
					}
				}
				for (const directives of Object.values(named)) directives.sort();
				expect(named).toEqual(ALLOWED);
				// A directive with no source at all would not show up above.
				expect(Object.keys(csp.reportOnly).sort()).toEqual([...new Set(Object.values(ALLOWED).flat())].sort());
				expect(mod.CSP_REPORT_PATH).toBe('/api/csp-report');
			})
		);
		expect(readFileSync('src/routes/api/csp-report/+server.ts', 'utf8')).toContain('export const POST');
	});
});

describe('sveltekit.options.js content security policy', () => {
	it('lets the comment finder show every YouTube image host it accepts', async () => {
		const { AVATAR_HOST, THUMBNAIL_HOST } = await import('./src/lib/server/commentSearch');
		await fc.assert(
			fc.asyncProperty(target, fc.shuffledSubarray([THUMBNAIL_HOST, AVATAR_HOST], { minLength: 2 }), async (adapter, hosts) => {
				const imgSrc: string[] = (await loadConfig(adapter)).csp.reportOnly['img-src'];
				for (const host of hosts) expect(imgSrc).toContain(`https://${host}`);
			})
		);
	});
});
