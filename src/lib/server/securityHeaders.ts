import { env } from '$env/dynamic/private';
import { parseAnalyticsHostnames, validateAnalyticsConfig } from '$lib/analytics-config';

/**
 * Response security headers applied to every response that leaves handle()
 * (src/hooks.server.ts). Static files served by the adapter before handle()
 * runs (/_app/immutable, static/) do not pass through here.
 *
 * - HSTS: one year, no includeSubDomains and no preload, so a subdomain that
 *   is not on HTTPS yet keeps working and the policy can still be withdrawn.
 * - frame-ancestors is the only enforced CSP directive: it backs
 *   X-Frame-Options and restricts nothing else. The full policy is
 *   report-only (`csp` in sveltekit.options.js); this module adds the runtime
 *   Umami analytics origin to its connect-src.
 * - Permissions-Policy denies only features no page uses.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	'Strict-Transport-Security': 'max-age=31536000',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'strict-origin-when-cross-origin',
	'X-Frame-Options': 'DENY',
	'Content-Security-Policy': "frame-ancestors 'none'",
	'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'
});

const REPORT_ONLY_HEADER = 'content-security-policy-report-only';
let nextAnalyticsOriginLog = 0;

/** Appends a source to a policy's connect-src; a policy without one is a config error. */
export function addConnectSource(policy: string, source: string): string {
	const directives = policy.split(';').map((directive) => directive.trim()).filter(Boolean);
	const index = directives.findIndex((directive) => directive.split(/\s+/)[0] === 'connect-src');
	if (index === -1) throw new Error('report-only CSP has no connect-src directive');
	return directives.map((directive, i) => (i === index ? `${directive} ${source}` : directive)).join('; ');
}

/**
 * The Umami origin the browser posts analytics to, validated exactly as
 * /api/analytics validates it, or null when analytics is off.
 */
export function analyticsConnectOrigin(): string | null {
	if ([undefined, '', 'false'].includes(env.ANALYTICS_ENABLED)) return null;
	if (env.ANALYTICS_ENABLED !== 'true') throw new Error('ANALYTICS_ENABLED must be true or false');
	const hostnames = parseAnalyticsHostnames(env.ANALYTICS_ALLOWED_HOSTNAMES);
	return validateAnalyticsConfig({ umamiUrl: env.UMAMI_URL, websiteId: env.UMAMI_WEBSITE_ID, hostname: hostnames[0] }).umamiUrl;
}

function allowAnalyticsInReportOnlyPolicy(headers: Headers): void {
	const policy = headers.get(REPORT_ONLY_HEADER);
	if (policy === null) return;
	try {
		const origin = analyticsConnectOrigin();
		if (origin !== null) headers.set(REPORT_ONLY_HEADER, addConnectSource(policy, origin));
	} catch (cause) {
		// Report-only, so nothing is blocked: the page still renders and analytics
		// reports its own misconfiguration to the visitor. Logged at most once a
		// minute per worker so a bad setting cannot flood the server log.
		const now = Date.now();
		if (now >= nextAnalyticsOriginLog) {
			nextAnalyticsOriginLog = now + 60_000;
			console.error('report-only CSP: analytics origin not added to connect-src:', cause);
		}
	}
}

export function applySecurityHeaders(headers: Headers): void {
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
	allowAnalyticsInReportOnlyPolicy(headers);
}
