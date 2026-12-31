import { expect, type Mock } from 'vitest';

const isPlainObject = (value: unknown) => typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** Every line a console spy caught says what happened: it opens with words, names no undefined value, and no detail it carries is empty. */
export function expectInformativeLogs(...spies: unknown[]): void {
	for (const [message, ...details] of (spies as Mock[]).flatMap((spy) => spy.mock.calls)) {
		expect(message).toMatch(/^\S/);
		expect(message).not.toMatch(/\bundefined\b/);
		for (const detail of details) {
			if (typeof detail === 'string') expect(detail).toMatch(/^\S/);
			if (detail instanceof Error) expect(detail.message).toMatch(/^[^\s.]/);
			if (isPlainObject(detail)) expect(Object.keys(detail as object)).not.toEqual([]);
		}
	}
}

/** The `key=value` fields written on the lines a console spy caught; a later line wins. */
export function loggedFields(...spies: unknown[]): Record<string, string> {
	return Object.fromEntries((spies as Mock[]).flatMap((spy) => spy.mock.calls).flatMap(([message]) => [...String(message).matchAll(/\b(\w+)=([^\s,;)]+)/g)].map(([, key, value]) => [key, value])));
}
