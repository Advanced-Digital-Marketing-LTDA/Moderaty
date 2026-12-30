import * as fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { load } from './+layout.server';

const env = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock('$env/dynamic/private', () => ({ env }));

const run = (appUrl: string | undefined) => {
	env.APP_URL = appUrl;
	return load({ url: new URL('https://untrusted-request.example/blogs/') } as never);
};
const origin = fc.tuple(fc.constantFrom('http', 'https', 'HTTPS'), fc.domain(), fc.option(fc.integer({ min: 1, max: 65535 })), fc.constantFrom('', '/'))
	.map(([scheme, host, port, slash]) => `${scheme}://${host}${port === null ? '' : `:${port}`}${slash}`);
const secret = fc.uuid();

test('blog pages get the configured origin, whatever host the request named', () => {
	fc.assert(
		fc.property(origin, (configured) => {
			expect(run(configured)).toEqual({ siteOrigin: new URL(configured).origin });
		})
	);
});

test('an APP_URL that is not a bare http(s) origin fails without being repeated', () => {
	const invalid = fc.oneof(
		fc.constantFrom(undefined, ''),
		fc.tuple(origin, secret).chain(([base, token]) => {
			const root = new URL(base).origin;
			const host = root.slice(root.indexOf('//') + 2);
			return fc.constantFrom(
				`${root}/${token}`, `${root}?token=${token}`, `${root}/#${token}`, `${root}?`, `${root}#`,
				`https://${token}@${host}`, `https://user:${token}@${host}`, `ftp://${host}/`, `${host}/${token}`, `https://[${token}`
			);
		})
	);
	fc.assert(
		fc.property(invalid, (appUrl) => {
			let thrown: unknown;
			try {
				run(appUrl);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toMatchObject({ status: 500, body: { message: expect.stringContaining('APP_URL') } });
			for (const part of (appUrl ?? '').match(/[0-9a-f-]{36}/g) ?? []) expect(JSON.stringify(thrown)).not.toContain(part);
		}),
		{ numRuns: 300 }
	);
});
