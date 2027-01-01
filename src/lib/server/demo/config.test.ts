import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { requireDemoPages } from './config';
import '../testarbitraries';

const clientArb = (prefix: string) => fc.stringMatching(/^[a-z0-9]{0,8}$/).map((rest) => `${prefix}${rest}-synthetic.apps.googleusercontent.com`);
const devClientArb = fc.oneof(fc.constant(undefined), clientArb('880114106606-kmn2b9p'));
const productionClientArb = clientArb('880114106606-1t4edg0');

const labelArb = fc.stringMatching(/^[a-z]([a-z0-9]{0,8}[a-z0-9])?$/);
// Hosts that are not production, some of them made from its name.
const devHostArb = fc.oneof(
	fc.constant('localhost:5173'),
	labelArb.map((label) => `${label}.example`),
	labelArb.filter((label) => label !== 'www').map((label) => `${label}.moderaty.com`),
	labelArb.map((label) => `moderaty.com.${label}.example`),
	labelArb.map((label) => `${label}moderaty.com`)
);
// The production host in every spelling that a browser reads as the same address.
const productionHostArb = fc
	.tuple(fc.constantFrom('moderaty.com', 'www.moderaty.com'), fc.boolean(), fc.constantFrom('', '.'), fc.constantFrom('', ':8443'))
	.map(([host, capitals, dot, port]) => (capitals ? host.toUpperCase() : host) + dot + port);
const urlArb = (host: fc.Arbitrary<string>) => fc.tuple(fc.constantFrom('http', 'https'), host, fc.constantFrom('', '/', '/app')).map(([scheme, name, path]) => `${scheme}://${name}${path}`);

/** What the gate does with these settings: the refusal, if any, and what the server log says. */
function gate(settings: Record<string, string | undefined>) {
	for (const key of Object.keys(mocks.env)) delete mocks.env[key];
	Object.assign(mocks.env, settings);
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	log.mockClear();
	const answer = (status: number, message?: string) => ({ status, message, logs: log.mock.calls.map((call) => call.join(' ')) });
	try {
		requireDemoPages();
	} catch (thrown) {
		const { status, body } = thrown as { status: number; body: { message: string } };
		return answer(status, body.message);
	}
	return answer(200);
}

afterEach(() => vi.restoreAllMocks());

test('the demo pages open only when switched on away from production', () => {
	fc.assert(
		fc.property(urlArb(devHostArb), devClientArb, (APP_URL, GOOGLE_CLIENT_ID) => {
			expect(gate({ DEMO_PAGES_ENABLED: 'true', APP_URL, GOOGLE_CLIENT_ID })).toEqual({ status: 200, logs: [] });
		})
	);
});

test('either sign of production keeps them shut, and the log says which one it was', () => {
	fc.assert(
		fc.property(urlArb(devHostArb), urlArb(productionHostArb), devClientArb, productionClientArb, fc.boolean(), (devUrl, productionUrl, devClient, productionClient, byAddress) => {
			const { status, message, logs } = gate({
				DEMO_PAGES_ENABLED: 'true',
				APP_URL: byAddress ? productionUrl : devUrl,
				GOOGLE_CLIENT_ID: byAddress ? devClient : productionClient
			});
			expect([status, logs.length]).toEqual([500, 1]);
			expect(message).toMatch(/not available/);
			expect(logs[0]).toMatch(byAddress ? /demo pages refused: APP_URL host \S*moderaty\.com/ : /demo pages refused: GOOGLE_CLIENT_ID/);
		})
	);
});

test('switched off, they look like pages that do not exist, on any deployment', () => {
	fc.assert(
		fc.property(
			fc.constantFrom(undefined, '', 'false'),
			fc.option(urlArb(fc.oneof(devHostArb, productionHostArb)), { nil: undefined }),
			fc.oneof(devClientArb, productionClientArb),
			(DEMO_PAGES_ENABLED, APP_URL, GOOGLE_CLIENT_ID) => {
				expect(gate({ DEMO_PAGES_ENABLED, APP_URL, GOOGLE_CLIENT_ID })).toEqual({ status: 404, message: 'Not Found', logs: [] });
			}
		)
	);
});

test('a switch that is neither on nor off, or a missing address, is refused with the setting to fix', () => {
	const unclearArb = fc.oneof(fc.string({ minLength: 1 }), fc.constantFrom('TRUE', 'true ', ' false', '1', 'yes')).filter((value) => value !== 'true' && value !== 'false');
	fc.assert(
		fc.property(unclearArb, fc.constantFrom(undefined, ''), urlArb(devHostArb), fc.boolean(), (unclear, missing, url, badSwitch) => {
			const { status, message, logs } = gate(badSwitch ? { DEMO_PAGES_ENABLED: unclear, APP_URL: url } : { DEMO_PAGES_ENABLED: 'true', APP_URL: missing });
			const setting = badSwitch ? 'DEMO_PAGES_ENABLED' : 'APP_URL';
			expect([status, logs.length]).toEqual([500, 1]);
			expect(message).toContain(setting);
			expect(logs[0]).toContain(badSwitch ? `${setting}=${JSON.stringify(unclear)}` : `${setting} is unset`);
		})
	);
});
