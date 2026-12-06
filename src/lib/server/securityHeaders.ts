/**
 * Response security headers applied to every response that leaves handle()
 * (src/hooks.server.ts). Static files served by the adapter before handle()
 * runs (/_app/immutable, static/) do not pass through here.
 *
 * - HSTS: one year, no includeSubDomains and no preload, so a subdomain that
 *   is not on HTTPS yet keeps working and the policy can still be withdrawn.
 * - frame-ancestors is the only CSP directive sent: it backs X-Frame-Options
 *   and restricts nothing else. A full CSP ships separately, report-only first.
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

export function applySecurityHeaders(headers: Headers): void {
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
}
