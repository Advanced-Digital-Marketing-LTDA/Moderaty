import { describe, expect, it, vi } from 'vitest';
import { blockedSource, createReportLogger, CspReportError, parseCspReports, readBodyWithin } from './cspReport';

const legacy = (report: Record<string, unknown>) => JSON.stringify({ 'csp-report': report });
const legacyReport = {
	'document-uri': 'https://moderaty.com/pricing?coupon=secret#top',
	'effective-directive': 'script-src-elem',
	'violated-directive': 'script-src',
	'blocked-uri': 'https://evil.example/x.js?token=abc',
	disposition: 'report'
};

describe('parseCspReports (report-uri format)', () => {
	it('keeps only directive, blocked origin, document path and disposition', () => {
		expect(parseCspReports('application/csp-report', legacy(legacyReport))).toEqual({
			violations: [{ directive: 'script-src-elem', blocked: 'https://evil.example', documentPath: '/pricing', disposition: 'report' }],
			skipped: 0
		});
	});

	it('falls back to violated-directive when effective-directive is absent', () => {
		const { violations } = parseCspReports('application/csp-report', legacy({ ...legacyReport, 'effective-directive': undefined, 'violated-directive': 'style-src-attr \'self\'' }));
		expect(violations[0].directive).toBe('style-src-attr');
	});

	it.each([
		['not JSON', '{'],
		['not an object', '[]'],
		['no csp-report key', JSON.stringify({ report: {} })],
		['missing blocked-uri', legacy({ ...legacyReport, 'blocked-uri': undefined })],
		['relative document-uri', legacy({ ...legacyReport, 'document-uri': '/pricing' })],
		['unknown disposition', legacy({ ...legacyReport, disposition: 'block' })],
		['oversized field', legacy({ ...legacyReport, 'blocked-uri': 'https://a.example/' + 'x'.repeat(3000) })],
		['non-directive name', legacy({ ...legacyReport, 'effective-directive': '<script>' })]
	])('rejects a report that is %s', (_label, body) => {
		expect(() => parseCspReports('application/csp-report', body)).toThrow(CspReportError);
	});

	it('rejects an unsupported content type', () => {
		expect(() => parseCspReports('text/plain', legacy(legacyReport))).toThrow(CspReportError);
	});
});

describe('parseCspReports (Reporting API format)', () => {
	const item = { type: 'csp-violation', body: { documentURL: 'https://moderaty.com/blogs/a?x=1', effectiveDirective: 'connect-src', blockedURL: 'https://umami.example/api/send', disposition: 'report' } };

	it('reads csp-violation items and counts malformed ones as skipped', () => {
		const body = JSON.stringify([item, { type: 'deprecation', body: {} }, { type: 'csp-violation', body: { ...item.body, documentURL: 7 } }, null]);
		expect(parseCspReports('application/reports+json', body)).toEqual({
			violations: [{ directive: 'connect-src', blocked: 'https://umami.example', documentPath: '/blogs/a', disposition: 'report' }],
			skipped: 3
		});
	});

	it('rejects a body that is not an array', () => {
		expect(() => parseCspReports('application/reports+json', JSON.stringify(item))).toThrow(CspReportError);
	});
});

describe('blockedSource', () => {
	it.each([
		['inline', 'inline'],
		['eval', 'eval'],
		['data:image/png;base64,AAAA', 'data:'],
		['https://cdn.example:8443/a/b?c=d', 'https://cdn.example:8443'],
		['wss://socket.example/path', 'wss://socket.example'],
		['not a url', 'unparseable']
	])('reduces %s to %s', (input, expected) => {
		expect(blockedSource(input)).toBe(expected);
	});
});

describe('readBodyWithin', () => {
	it('returns the text when it fits and null when it exceeds the limit', async () => {
		expect(await readBodyWithin(new Request('http://x/', { method: 'POST', body: 'abcd' }), 4)).toBe('abcd');
		expect(await readBodyWithin(new Request('http://x/', { method: 'POST', body: 'abcde' }), 4)).toBeNull();
		expect(await readBodyWithin(new Request('http://x/', { method: 'POST' }), 4)).toBe('');
	});
});

describe('createReportLogger', () => {
	it('writes at most perMinute lines a minute, then reports the dropped count', () => {
		const log = vi.fn();
		let time = 1_000;
		const record = createReportLogger(2, log, () => time);
		record({ n: 1 });
		record({ n: 2 });
		record({ n: 3 });
		record({ n: 4 });
		expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{ n: 1 }, { n: 2 }]);
		time += 59_999;
		record({ n: 5 });
		expect(log).toHaveBeenCalledTimes(2);
		time += 1;
		record({ n: 6 });
		expect(log.mock.calls.slice(2).map(([line]) => JSON.parse(line))).toEqual([{ type: 'csp_report_dropped', count: 3 }, { n: 6 }]);
	});
});
