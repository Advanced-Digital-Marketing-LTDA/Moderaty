import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { addConnectSource, analyticsConnectOrigin, applySecurityHeaders } from './securityHeaders';

const POLICY = "default-src 'self'; connect-src 'self'; report-uri /api/csp-report";
const ANALYTICS_ON = {
	ANALYTICS_ENABLED: 'true',
	UMAMI_URL: 'https://umami.example',
	UMAMI_WEBSITE_ID: '0f8c2b1e-3d4a-4b5c-8d6e-7f8091a2b3c4',
	ANALYTICS_ALLOWED_HOSTNAMES: 'moderaty.com'
};

beforeEach(() => {
	for (const key of Object.keys(mocks.env)) delete mocks.env[key];
});
afterEach(() => vi.restoreAllMocks());

describe('addConnectSource', () => {
	it('appends the source to connect-src only', () => {
		expect(addConnectSource(POLICY, 'https://umami.example')).toBe("default-src 'self'; connect-src 'self' https://umami.example; report-uri /api/csp-report");
	});

	it('does not mistake a directive that merely starts with connect-src', () => {
		expect(() => addConnectSource("connect-src-elem 'self'", 'https://umami.example')).toThrow('no connect-src');
	});
});

describe('analyticsConnectOrigin', () => {
	it.each([undefined, '', 'false'])('is null when ANALYTICS_ENABLED is %j', (value) => {
		mocks.env.ANALYTICS_ENABLED = value;
		expect(analyticsConnectOrigin()).toBeNull();
	});

	it('returns the validated Umami origin when analytics is on', () => {
		Object.assign(mocks.env, ANALYTICS_ON);
		expect(analyticsConnectOrigin()).toBe('https://umami.example');
	});

	it('rejects the whole hostname list when any entry is invalid, as /api/analytics does (review)', () => {
		Object.assign(mocks.env, ANALYTICS_ON, { ANALYTICS_ALLOWED_HOSTNAMES: 'moderaty.com,not a host' });
		expect(() => analyticsConnectOrigin()).toThrow('ANALYTICS_ALLOWED_HOSTNAMES must contain exact DNS hostnames');
	});

	it('throws on an invalid switch value or a non-HTTPS Umami URL', () => {
		mocks.env.ANALYTICS_ENABLED = 'yes';
		expect(() => analyticsConnectOrigin()).toThrow('ANALYTICS_ENABLED must be true or false');
		Object.assign(mocks.env, ANALYTICS_ON, { UMAMI_URL: 'http://umami.example' });
		expect(() => analyticsConnectOrigin()).toThrow('Invalid analytics HTTPS origin');
	});
});

describe('applySecurityHeaders report-only policy', () => {
	it('adds the Umami origin to the report-only connect-src when analytics is on', () => {
		Object.assign(mocks.env, ANALYTICS_ON);
		const headers = new Headers({ 'content-security-policy-report-only': POLICY });
		applySecurityHeaders(headers);
		expect(headers.get('content-security-policy-report-only')).toBe("default-src 'self'; connect-src 'self' https://umami.example; report-uri /api/csp-report");
		expect(headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
	});

	it('leaves the report-only policy unchanged when analytics is off', () => {
		const headers = new Headers({ 'content-security-policy-report-only': POLICY });
		applySecurityHeaders(headers);
		expect(headers.get('content-security-policy-report-only')).toBe(POLICY);
	});

	it('adds no report-only policy to responses that have none', () => {
		Object.assign(mocks.env, ANALYTICS_ON);
		const headers = new Headers();
		applySecurityHeaders(headers);
		expect(headers.has('content-security-policy-report-only')).toBe(false);
	});

	it('logs a misconfigured analytics origin loudly and keeps the page policy', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		Object.assign(mocks.env, ANALYTICS_ON, { UMAMI_URL: 'not a url' });
		const headers = new Headers({ 'content-security-policy-report-only': POLICY });
		applySecurityHeaders(headers);
		expect(headers.get('content-security-policy-report-only')).toBe(POLICY);
		expect(error).toHaveBeenCalledWith('report-only CSP: analytics origin not added to connect-src:', expect.any(Error));
	});
});
