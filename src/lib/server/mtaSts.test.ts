import { describe, expect, it } from 'vitest';
import { MTA_STS_MAX_AGE_SECONDS, MTA_STS_MODE, MTA_STS_MX_HOSTS, MTA_STS_POLICY } from './mtaSts';
import { GET } from '../../routes/.well-known/mta-sts.txt/+server';

// RFC 8461 §3.2: CRLF-terminated "key: value" lines; version first; mx may
// repeat; max_age is 0–31557600 seconds.
function parsePolicy(text: string) {
	expect(text.endsWith('\r\n')).toBe(true);
	const lines = text.slice(0, -2).split('\r\n');
	const pairs = lines.map((line) => {
		const match = /^([a-z_]+): ([^\r\n]+)$/.exec(line);
		if (!match) throw new Error(`invalid policy line: ${JSON.stringify(line)}`);
		return [match[1], match[2]] as const;
	});
	return pairs;
}

describe('MTA-STS policy', () => {
	it('is a valid RFC 8461 policy for the Proton MX hosts in testing mode', () => {
		const pairs = parsePolicy(MTA_STS_POLICY);
		expect(pairs[0]).toEqual(['version', 'STSv1']);
		const single = (key: string) => {
			const values = pairs.filter(([name]) => name === key).map(([, value]) => value);
			expect(values).toHaveLength(1);
			return values[0];
		};
		expect(single('mode')).toBe('testing');
		expect(Number(single('max_age'))).toBe(86_400);
		expect(pairs.filter(([name]) => name === 'mx').map(([, value]) => value)).toEqual(['mail.protonmail.ch', 'mailsec.protonmail.ch']);
		expect(new Set(pairs.map(([name]) => name))).toEqual(new Set(['version', 'mode', 'mx', 'max_age']));
	});

	it('keeps the exported settings consistent with the served text', () => {
		expect(MTA_STS_MODE).toBe('testing');
		expect(MTA_STS_MAX_AGE_SECONDS).toBeGreaterThan(0);
		expect(MTA_STS_MAX_AGE_SECONDS).toBeLessThanOrEqual(31_557_600);
		expect(MTA_STS_MX_HOSTS.every((host) => /^[a-z0-9.-]+$/.test(host))).toBe(true);
	});

	it('is served as text/plain at /.well-known/mta-sts.txt', async () => {
		const response = await GET({} as never);
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
		expect(await response.text()).toBe(MTA_STS_POLICY);
	});
});
