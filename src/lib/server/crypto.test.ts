import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { decrypt, encrypt } from './crypto';
import './testarbitraries';

const secretArb = fc.string({ minLength: 1, maxLength: 80, unit: 'grapheme' });
const textArb = fc.string({ maxLength: 300, unit: 'grapheme' });
const withSecret = <T>(secret: string | undefined, run: () => T): T => {
	mocks.env.ENCRYPTION_KEY = secret;
	return run();
};

test('only the secret that encrypted a text gives it back', () => {
	fc.assert(
		fc.property(textArb, fc.uniqueArray(secretArb, { minLength: 2, maxLength: 2 }), (text, [secret, other]) => {
			const payload = withSecret(secret, () => encrypt(text));
			expect(withSecret(secret, () => decrypt(payload))).toBe(text);
			expect(() => withSecret(other, () => decrypt(payload))).toThrow();
		})
	);
});

test('a payload with any bit changed is refused', () => {
	fc.assert(
		fc.property(textArb, secretArb, fc.nat(), fc.integer({ min: 0, max: 7 }), (text, secret, at, bit) => {
			const bytes = Buffer.from(withSecret(secret, () => encrypt(text)), 'base64');
			bytes[at % bytes.length] ^= 1 << bit;
			expect(() => decrypt(bytes.toString('base64'))).toThrow();
		})
	);
});

test('no two payloads start from the same nonce, even for the same text', () => {
	// AES-GCM loses both secrecy and integrity when a nonce repeats under one key.
	fc.assert(
		fc.property(textArb, secretArb, (text, secret) => {
			const nonces = withSecret(secret, () => Array.from({ length: 5 }, () => Buffer.from(encrypt(text), 'base64').subarray(0, 12).toString('hex')));
			expect(new Set(nonces).size).toBe(nonces.length);
		})
	);
});

test('without a secret nothing is encrypted or decrypted, and the error names the missing setting', () => {
	fc.assert(
		fc.property(textArb, secretArb, fc.constantFrom(undefined, ''), (text, secret, missing) => {
			const payload = withSecret(secret, () => encrypt(text));
			for (const run of [() => encrypt(text), () => decrypt(payload)]) expect(() => withSecret(missing, run)).toThrow(/ENCRYPTION_KEY/);
		})
	);
});
