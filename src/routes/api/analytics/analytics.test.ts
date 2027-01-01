import fc from 'fast-check';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

const runtime = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => runtime);

import { GET, POST } from './+server';

const SECRET = 'private-account-data';
const HOSTS = ['moderaty.example', 'www.moderaty.example', 'dev.moderaty.example'];
let now = 0;
beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterAll(() => vi.restoreAllMocks());

/** Replaces the whole deployment configuration and starts a fresh minute of the log allowance. */
function configure(settings: Record<string, string | undefined>) {
	for (const key of Object.keys(runtime.env)) delete runtime.env[key];
	Object.assign(runtime.env, settings);
	now += 60_000;
	vi.mocked(console.error).mockClear();
}
const logs = () => vi.mocked(console.error).mock.calls;

async function call(method: 'GET' | 'POST', host: string, claim: string | null = null) {
	const url = new URL(`https://${host}/api/analytics`);
	if (claim !== null) url.searchParams.set('hostname', claim);
	const request = new Request(url, method === 'POST' ? { method, body: `token=${SECRET}` } : {});
	const response = (await (method === 'GET' ? GET : POST)({ url, request } as never)) as Response;
	// An answer depends on the running configuration, so no cache may keep it.
	expect(response.headers.get('cache-control')).toBe('no-store');
	const text = await response.text();
	return { status: response.status, body: text === '' ? '' : JSON.parse(text) };
}

const settingsArb = fc.record({
	ANALYTICS_ENABLED: fc.constant('true'),
	UMAMI_URL: fc.constantFrom('https://collector.example', 'https://collector.example:8443'),
	UMAMI_WEBSITE_ID: fc.uuid(),
	ANALYTICS_ALLOWED_HOSTNAMES: fc.subarray(HOSTS, { minLength: 1 })
}).map((settings) => ({ settings: { ...settings, ANALYTICS_ALLOWED_HOSTNAMES: settings.ANALYTICS_ALLOWED_HOSTNAMES.map((host, index) => (index ? ` ${host.toUpperCase()} ` : host)).join(',') }, hosts: settings.ANALYTICS_ALLOWED_HOSTNAMES }));
const claimArb = fc.option(fc.oneof(fc.constantFrom(...HOSTS), fc.constantFrom('', 'fork.example', 'moderaty.example.evil.test', 'notmoderaty.example', 'moderaty.example.', '*.moderaty.example', 'MODERATY.EXAMPLE')), { freq: 3 });

test('the collector settings go only to an exactly listed host, and always as configured right now', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(settingsArb, { minLength: 1, maxLength: 2 }), fc.constantFrom(...HOSTS, 'fork.example'), claimArb, async (configurations, server, claim) => {
			for (const { settings, hosts } of configurations) {
				configure(settings);
				// The browser names the page's host; without that, the address of the request counts.
				const host = claim ?? server;
				expect(await call('GET', server, claim)).toEqual({ status: 200, body: hosts.includes(host) ? { umamiUrl: settings.UMAMI_URL, websiteId: settings.UMAMI_WEBSITE_ID.toLowerCase(), hostname: host } : null });
				expect(await call('POST', server, claim)).toEqual(hosts.includes(host) ? { status: 204, body: '' } : { status: 200, body: null });
				expect(logs()).toEqual(hosts.includes(host) ? [[expect.stringMatching(/\w/)]] : []);
				expect(JSON.stringify(logs())).not.toContain(SECRET);
			}
		})
	);
});

test('analytics is off unless switched on, whatever else is configured', async () => {
	await fc.assert(
		fc.asyncProperty(settingsArb, fc.constantFrom(undefined, '', 'false'), fc.constantFrom('GET', 'POST'), fc.constantFrom({}, { UMAMI_WEBSITE_ID: 'invalid' }, { ANALYTICS_ALLOWED_HOSTNAMES: '*' }), async ({ settings, hosts }, enabled, method, leftover) => {
			configure({ ...settings, ...leftover, ANALYTICS_ENABLED: enabled });
			expect(await call(method, hosts[0])).toEqual({ status: 200, body: null });
			expect(logs()).toEqual([]);
		})
	);
});

test('a wrong setting turns analytics off for everyone and says so only in the log', async () => {
	const wrongArb = fc.oneof(
		fc.constantFrom('1', 'TRUE', 'yes', 'true ').map((value) => ['ANALYTICS_ENABLED', value]),
		fc.constantFrom(undefined, '', 'collector.example', 'http://collector.example', `https://user:${SECRET}@collector.example`, `https://user@collector.example`, `https://:${SECRET}@collector.example`, 'https://collector.example/path', `https://collector.example/?token=${SECRET}`, 'https://collector.example/#fragment', ' https://collector.example').map((value) => ['UMAMI_URL', value]),
		fc.constantFrom(undefined, '', 'not-a-uuid', '11111111-2222-4333-8444-555555555555\n', 'x11111111-2222-4333-8444-555555555555').map((value) => ['UMAMI_WEBSITE_ID', value]),
		fc.constantFrom(undefined, '', ',', '*', '*.moderaty.example', 'https://moderaty.example', 'moderaty.example:3000', 'moderaty.example/path', 'moderaty.example,', '-moderaty.example', 'moderaty-.example', 'a'.repeat(64), `${'a.'.repeat(50)}a`).map((value) => ['ANALYTICS_ALLOWED_HOSTNAMES', value])
	);
	await fc.assert(
		fc.asyncProperty(settingsArb, wrongArb, fc.constantFrom('GET', 'POST'), async ({ settings, hosts }, [name, value], method) => {
			configure({ ...settings, [name!]: value });
			const { status, body } = await call(method, hosts[0]);
			expect(status).toBe(503);
			expect(Object.keys(body)).toEqual(['message']);
			expect(JSON.stringify(body)).not.toContain(SECRET);
			expect(logs()).toEqual([[expect.stringMatching(/\w/), expect.any(Error)]]);
		}),
		{ numRuns: 300 }
	);
});

test('repeated failures are logged at most once a minute, whoever reports them', async () => {
	await fc.assert(
		fc.asyncProperty(settingsArb, fc.array(fc.tuple(fc.constantFrom(0, 1, 30_000, 59_999, 60_000), fc.boolean()), { minLength: 1, maxLength: 10, size: 'max' }), async ({ settings, hosts }, reports) => {
			configure(settings);
			let [last, expected] = [-Infinity, 0];
			for (const [wait, broken] of reports) {
				now += wait;
				runtime.env.ANALYTICS_ENABLED = broken ? 'broken' : 'true';
				await call('POST', hosts[0]);
				if (now - last >= 60_000) {
					last = now;
					expected++;
				}
				expect(logs()).toHaveLength(expected);
			}
		})
	);
});
