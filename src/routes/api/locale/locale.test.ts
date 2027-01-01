import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import { LOCALE_COOKIE, SUPPORTED_LOCALES } from '$lib/i18n/locale';
import '$lib/server/testarbitraries';

const env = vi.hoisted(() => ({}) as Record<string, string>);
vi.mock('$env/dynamic/private', () => ({ env }));

import { POST } from './+server';

const ORIGIN = 'https://moderaty.example';
beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));

/** Posts the language form; returns what the visitor gets and every cookie set. */
async function choose(fields: Record<string, string | File | null>, appUrl = ORIGIN) {
	env.APP_URL = appUrl;
	const body = new FormData();
	for (const [name, value] of Object.entries(fields)) if (value !== null) body.set(name, value);
	const cookies = { set: vi.fn() };
	const reply = await Promise.resolve(POST({ request: new Request(`${ORIGIN}/api/locale`, { method: 'POST', body }), cookies } as never)).catch((thrown) => thrown);
	return { reply, cookies: cookies.set.mock.calls };
}

const localeArb = fc.constantFrom(...SUPPORTED_LOCALES);
const pathArb = fc.tuple(fc.webPath().map((path) => `/${path.replace(/^\/+/, '')}`), fc.constantFrom('', '?next=1', '#s1')).map((parts) => parts.join(''));

test('a supported language is remembered in a guarded cookie and the visitor returns to the same page of this site', async () => {
	await fc.assert(
		fc.asyncProperty(localeArb, pathArb, fc.constantFrom(ORIGIN, 'http://localhost:5173'), async (locale, returnTo, appUrl) => {
			const { reply, cookies } = await choose({ locale, returnTo }, appUrl);
			expect(reply).toMatchObject({ status: 303, location: returnTo });
			expect(new URL(reply.location, ORIGIN).origin).toBe(ORIGIN);
			expect(cookies).toEqual([[LOCALE_COOKIE, locale, { path: '/', httpOnly: true, sameSite: 'lax', secure: appUrl.startsWith('https'), maxAge: 31_536_000 }]]);
		})
	);
});

test('an unknown language, or a return path a browser could take off this site, changes nothing', async () => {
	const file = new File(['en'], 'en');
	const controlArb = fc.oneof(fc.integer({ min: 0, max: 0x1f }), fc.constant(0x7f)).filter((code) => code !== 10 && code !== 13).map((code) => String.fromCharCode(code));
	const badPathArb = fc.oneof(
		fc.constantFrom<string | File | null>(null, '', 'pricing', '?a=1', 'javascript:alert(1)', file),
		fc.tuple(fc.constantFrom('https://', '//', '/\\', '\\', '\\\\'), fc.domain()).map((parts) => parts.join('')),
		fc.tuple(pathArb, fc.constantFrom('\\', '\n', '\r\n'), pathArb).map((parts) => parts.join('')),
		fc.tuple(fc.constantFrom('/', '/path'), controlArb, fc.constantFrom('/evil.example', 'x', '')).map((parts) => parts.join(''))
	);
	const badLocaleArb = fc.oneof(fc.constantFrom<string | File | null>(null, '', 'fr', 'EN', 'pt', 'en ', file), fc.string().filter((value) => !(SUPPORTED_LOCALES as readonly string[]).includes(value)));
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.record({ locale: localeArb, returnTo: badPathArb }), fc.record({ locale: badLocaleArb, returnTo: pathArb })), async (fields) => {
			const { reply, cookies } = await choose(fields);
			expect(reply.status).toBe(400);
			expect((await reply.json()).error).toMatch(/\w/);
			expect(cookies).toEqual([]);
		}),
		{ numRuns: 300 }
	);
});
