import fc from 'fast-check';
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
		const fields = { version: ['STSv1'], mode: ['testing'], max_age: ['86400'], mx: ['mail.protonmail.ch', 'mailsec.protonmail.ch'] };
		fc.assert(
			fc.property(fc.constantFrom(...Object.entries(fields)), ([key, values]) => {
				expect(pairs[0]).toEqual(['version', 'STSv1']);
				expect(pairs.filter(([name]) => name === key).map(([, value]) => value)).toEqual(values);
				expect(new Set(pairs.map(([name]) => name))).toEqual(new Set(Object.keys(fields)));
			})
		);
	})

it('keeps the exported settings consistent with the served text', () => {
		fc.assert(
			fc.property(fc.constantFrom(...MTA_STS_MX_HOSTS), (host) => {
				expect(MTA_STS_MODE).toBe('testing');
				expect(MTA_STS_MAX_AGE_SECONDS).toBeGreaterThan(0);
				expect(MTA_STS_MAX_AGE_SECONDS).toBeLessThanOrEqual(31_557_600);
				expect(host).toMatch(/^[a-z0-9.-]+$/);
				expect(MTA_STS_POLICY).toContain(`mx: ${host}`);
			})
		);
	})

it('is served as text/plain at /.well-known/mta-sts.txt', async () => {
		await fc.assert(
			fc.asyncProperty(fc.webUrl(), fc.string({ unit: 'grapheme-ascii' }).map((value) => value.replace(/[^ -~]/g, '')), async (url, accept) => {
				const response = await GET({ request: new Request(url, { headers: { accept } }), url: new URL(url) } as never);
				expect(response.status).toBe(200);
				expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
				expect(await response.text()).toBe(MTA_STS_POLICY);
			})
		);
	})
});
