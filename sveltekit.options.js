import adapterNetlify from '@sveltejs/adapter-netlify';
import adapterNode from '@sveltejs/adapter-node';

// Passed to the `sveltekit()` plugin in vite.config.ts (SvelteKit 3 no longer
// reads svelte.config.js). Two supported deployment targets (docs/COOLIFY.md):
// - Netlify (default): MODERATY_ADAPTER unset — every existing Netlify build
//   is unchanged.
// - Coolify (self-hosted): the Dockerfile builds with MODERATY_ADAPTER=node.
// The choice is made at BUILD time, so a single repo serves both targets.
// Any other value fails loudly — a build must never silently pick a target.
const deployTarget = process.env.MODERATY_ADAPTER;
if (deployTarget && deployTarget !== 'node') {
	throw new Error(
		`Unknown MODERATY_ADAPTER=${deployTarget} — use 'node' (Coolify) or leave it unset (Netlify)`
	);
}
const useNode = deployTarget === 'node';

/** Where browsers POST Content-Security-Policy violation reports. */
export const CSP_REPORT_PATH = '/api/csp-report';

// Report-only: browsers report violations to CSP_REPORT_PATH and block
// nothing. SvelteKit adds a per-request nonce to its own inline scripts.
// 'unsafe-inline' styles cover Svelte's style attributes; with it present
// SvelteKit adds no style nonce (a nonce would void 'unsafe-inline').
// The Umami analytics origin is runtime configuration, so
// src/lib/server/securityHeaders.ts adds it to connect-src per request.
// frame-ancestors is enforced separately by the Content-Security-Policy
// header set in src/lib/server/securityHeaders.ts.
/** @type {NonNullable<import('@sveltejs/kit/vite').Config['csp']>['reportOnly']} */
const cspReportOnly = {
	'default-src': ['self'],
	'script-src': ['self'],
	'style-src': ['self', 'unsafe-inline'],
	// YouTube thumbnails and commenter avatars on the comment finder (/tools/youtube-comment-searcher/).
	'img-src': ['self', 'data:', 'https://i.ytimg.com', 'https://yt3.ggpht.com'],
	'font-src': ['self'],
	'connect-src': ['self'],
	'form-action': ['self', 'https://accounts.google.com', 'https://checkout.stripe.com', 'https://billing.stripe.com'],
	'frame-ancestors': ['none'],
	'base-uri': ['self'],
	'object-src': ['none'],
	'report-uri': [CSP_REPORT_PATH]
};

export default {
	compilerOptions: {
		// Force runes mode for the project, except for libraries. Can be removed in Svelte 6.
		runes: (/** @type {{ filename: string }} */ { filename }) => filename.split(/[/\\]/).includes('node_modules') ? undefined : true,
		// Developer notes belong in source, not repeated in published HTML.
		preserveComments: false
	},
	adapter: useNode ? adapterNode() : adapterNetlify(),
	csp: { mode: /** @type {const} */ ('auto'), reportOnly: cspReportOnly },
	// `alias` is deprecated in SvelteKit 3 in favour of subpath imports (`#lib`).
	// Kept so `$lib` keeps resolving without rewriting every import; migrate in a follow-up.
	alias: { $lib: 'src/lib' },
	// Every page carries its own styles, so the first paint never waits for a CSS
	// file queued behind fonts and scripts. Above the size of the largest CSS file.
	inlineStyleThreshold: 20_000
};
