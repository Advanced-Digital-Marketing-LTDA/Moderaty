/**
 * Parses Content-Security-Policy violation reports from browsers. Report
 * bodies are untrusted: only the directive, the blocked source reduced to an
 * origin or keyword, the page's route template (never its path parameters,
 * which can be bearer tokens such as /invite/[token]) and the disposition
 * survive. A malformed report body is rejected; a malformed item
 * inside a valid batch is skipped and counted.
 */
export const CSP_REPORT_MAX_BYTES = 8_192;
export const CSP_REPORT_CONTENT_TYPES: readonly string[] = Object.freeze(['application/csp-report', 'application/reports+json']);

const MAX_FIELD_LENGTH = 2_048;
const BLOCKED_KEYWORDS = new Set(['inline', 'eval', 'wasm-eval', 'self', 'trusted-types-policy', 'trusted-types-sink']);

export type CspViolation = {
	directive: string;
	blocked: string;
	route: string;
	disposition: 'enforce' | 'report';
};

export class CspReportError extends Error {}

const UNMATCHED_ROUTE = 'unmatched';

type RouteMatcher = { route: string; pattern: RegExp; dynamicSegments: number };

/**
 * Matches a pathname to the route id it renders, so a report names
 * `/invite/[token]` and never the token itself. `(group)` segments are not part
 * of the URL; static segments win over parameters, as in SvelteKit's router.
 * Anything that matches no route is reported as `unmatched`, never verbatim.
 */
export function createRouteMatcher(routeIds: readonly string[]): (pathname: string) => string {
	const matchers: RouteMatcher[] = routeIds.map((id) => {
		const segments = id.split('/').filter((segment) => segment !== '' && !/^\(.+\)$/.test(segment));
		const route = '/' + segments.join('/');
		const source = segments.map((segment) => (/^\[[^\]]+\]$/.test(segment) ? '/[^/]+' : '/' + segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
		return { route, pattern: new RegExp(`^${source}/?$`), dynamicSegments: segments.filter((segment) => segment.startsWith('[')).length };
	}).sort((a, b) => a.dynamicSegments - b.dynamicSegments);
	return (pathname) => matchers.find((matcher) => matcher.pattern.test(pathname))?.route ?? UNMATCHED_ROUTE;
}

// Only the keys (route file paths) are used; the lazy loaders are never called.
// Stryker disable next-line all: Vite replaces import.meta.glob at build time and cannot parse an instrumented call.
const PAGE_ROUTE_IDS = Object.keys(import.meta.glob('/src/routes/**/+page.svelte', { query: '?raw', import: 'default' })).map((file) =>
	file.slice('/src/routes'.length, -'/+page.svelte'.length) || '/'
);

export const reportedRoute = createRouteMatcher(PAGE_ROUTE_IDS);

function field(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD_LENGTH ? value : null;
}

/** Reduces a blocked URL to its origin, scheme or CSP keyword, never its path or query. */
export function blockedSource(value: string): string {
	if (BLOCKED_KEYWORDS.has(value)) return value;
	try {
		const url = new URL(value);
		return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'wss:' || url.protocol === 'ws:' ? url.origin : url.protocol;
	} catch {
		return 'unparseable';
	}
}

function toViolation(directive: unknown, blocked: unknown, documentUrl: unknown, disposition: unknown): CspViolation | null {
	const name = field(directive);
	const source = field(blocked);
	const page = field(documentUrl);
	if (name === null || !/^[a-z-]+$/.test(name.split(' ')[0]) || source === null || page === null) return null;
	if (disposition !== 'enforce' && disposition !== 'report') return null;
	let pathname: string;
	try {
		pathname = new URL(page).pathname;
	} catch {
		return null;
	}
	return { directive: name.split(' ')[0], blocked: blockedSource(source), route: reportedRoute(pathname), disposition };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** report-uri format: one `{ "csp-report": {...} }` object per request. */
function parseLegacy(body: unknown): CspViolation[] {
	if (!isRecord(body) || !isRecord(body['csp-report'])) throw new CspReportError('csp-report body is not an object');
	const report = body['csp-report'];
	const violation = toViolation(report['effective-directive'] ?? report['violated-directive'], report['blocked-uri'], report['document-uri'], report.disposition);
	if (violation === null) throw new CspReportError('csp-report is missing required fields');
	return [violation];
}

/** Reporting API format: an array of reports, of which only csp-violation is read. */
function parseReportingApi(body: unknown): { violations: CspViolation[]; skipped: number } {
	if (!Array.isArray(body)) throw new CspReportError('reports+json body is not an array');
	const violations: CspViolation[] = [];
	let skipped = 0;
	for (const item of body) {
		const report = isRecord(item) && item.type === 'csp-violation' && isRecord(item.body) ? item.body : null;
		const violation = report && toViolation(report.effectiveDirective, report.blockedURL, report.documentURL, report.disposition);
		if (violation) violations.push(violation);
		else skipped++;
	}
	return { violations, skipped };
}

export function parseCspReports(contentType: string, text: string): { violations: CspViolation[]; skipped: number } {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new CspReportError('report body is not JSON');
	}
	if (contentType === 'application/csp-report') return { violations: parseLegacy(body), skipped: 0 };
	if (contentType === 'application/reports+json') return parseReportingApi(body);
	throw new CspReportError(`unsupported report content type ${contentType}`);
}

/** Reads at most `limit` bytes of a request body; null when it is larger. */
export async function readBodyWithin(request: Request, limit: number): Promise<string | null> {
	if (request.body === null) return '';
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Bounded server logging: at most `perMinute` lines a minute per worker, then
 * one line counting what was dropped, so a flood of reports cannot fill the log.
 */
export function createReportLogger(perMinute: number, log: (line: string) => void, now: () => number = Date.now) {
	let windowEnd = 0;
	let written = 0;
	let dropped = 0;
	return (record: Record<string, unknown>) => {
		const time = now();
		if (time >= windowEnd) {
			if (dropped > 0) log(JSON.stringify({ type: 'csp_report_dropped', count: dropped }));
			windowEnd = time + 60_000;
			written = 0;
			dropped = 0;
		}
		if (written >= perMinute) {
			dropped++;
			return;
		}
		written++;
		log(JSON.stringify(record));
	};
}
