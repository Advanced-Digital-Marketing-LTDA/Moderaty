import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST } from './+server';

afterEach(() => vi.restoreAllMocks());

const report = JSON.stringify({
	'csp-report': {
		'document-uri': 'https://moderaty.com/login?next=/dashboard',
		'effective-directive': 'script-src-elem',
		'blocked-uri': 'https://evil.example/x.js?token=abc',
		disposition: 'report'
	}
});

function post(body: BodyInit | null, headers: Record<string, string>) {
	return POST({ request: new Request('https://moderaty.com/api/csp-report', { method: 'POST', body, headers }) } as never) as Promise<Response>;
}

describe('POST /api/csp-report', () => {
	it('logs a valid report without its query strings and answers 204', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const response = await post(report, { 'content-type': 'application/csp-report' });
		expect(response.status).toBe(204);
		expect(warn).toHaveBeenCalledTimes(1);
		const line = warn.mock.calls[0][0] as string;
		expect(JSON.parse(line)).toEqual({ type: 'csp_violation', directive: 'script-src-elem', blocked: 'https://evil.example', route: '/login', disposition: 'report' });
		expect(line).not.toContain('token');
		expect(line).not.toContain('next=');
	});

	it('logs an invite page violation without the invite token (review)', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const token = 'tok_5d4c3b2a19f8e7d6c5b4a3928170f6e5';
		const body = JSON.stringify({ 'csp-report': { 'document-uri': `https://moderaty.com/invite/${token}`, 'effective-directive': 'img-src', 'blocked-uri': 'https://img.example/a.png', disposition: 'report' } });
		expect((await post(body, { 'content-type': 'application/csp-report' })).status).toBe(204);
		const line = warn.mock.calls[0][0] as string;
		expect(line).not.toContain(token);
		expect(JSON.parse(line).route).toBe('/invite/[token]');
	});

	it('rejects other content types with 415', async () => {
		const response = await post(report, { 'content-type': 'application/json' });
		expect(response.status).toBe(415);
	});

	it('rejects a declared oversized body with 413 before reading it', async () => {
		const response = await post(report, { 'content-type': 'application/csp-report', 'content-length': '9000' });
		expect(response.status).toBe(413);
	});

	it('rejects a streamed body over 8 KB with 413', async () => {
		const response = await post('x'.repeat(8_193), { 'content-type': 'application/csp-report' });
		expect(response.status).toBe(413);
	});

	it('rejects a malformed report with 400 and logs the rejection', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const response = await post('{"csp-report": 1}', { 'content-type': 'application/csp-report' });
		expect(response.status).toBe(400);
		expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({ type: 'csp_report_rejected', reason: 'csp-report body is not an object' });
	});
});
