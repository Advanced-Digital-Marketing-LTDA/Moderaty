import * as fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/db', () => {
	throw new Error('demo pages must never load the database module');
});

import { DEMO_CHANNEL_ID, DEMO_COMMENTS } from '$lib/server/demo/fixtures';

// Every demo load, found on disk: a new one is held to the same gate.
const loads = Object.entries(import.meta.glob<{ load: (event: unknown) => unknown }>('./**/+{layout,page}.server.ts', { eager: true }))
	.map(([file, module]) => [file, module.load] as const);
const event = (path: string) => ({ url: new URL(path, 'http://localhost:5173') });
const tabs = ['/demo/channel', '/demo/channel/queue', '/demo/channel/rules', '/demo/channel/log'];

function setEnv(values: Record<string, string | undefined>) {
	for (const key of Object.keys(mocks.env)) delete mocks.env[key];
	Object.assign(mocks.env, values);
}

function outcome(run: () => unknown): { data: unknown } | { status: number } {
	try {
		return { data: run() };
	} catch (thrown) {
		return { status: (thrown as { status: number }).status };
	}
}

const PRODUCTION_CLIENT = '880114106606-1t4edg0';
const devUrl = fc.oneof(
	fc.integer({ min: 1024, max: 65535 }).map((port) => `http://localhost:${port}`),
	fc.domain().filter((host) => !/^(www\.)?moderaty\.com$/.test(host)).map((host) => `https://${host}`)
);
const productionUrl = fc.tuple(fc.constantFrom('https', 'http'), fc.constantFrom('', 'www.'), fc.constantFrom('', '.'), fc.constantFrom('', '/', ':8443'))
	.map(([scheme, www, dot, rest]) => `${scheme}://${www}MODERATY.com${dot}${rest}`);
const clientId = fc.option(fc.string({ maxLength: 20 }).map((tail) => `dev-${tail}`), { nil: undefined });

beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

test('a demo load serves data only when the flag is on away from production', () => {
	expect(loads.length).toBeGreaterThan(0);
	const flag = fc.option(fc.oneof(fc.constant('true'), fc.constant('false'), fc.constant(''), fc.string()), { nil: undefined });
	const deployment = fc.record({
		DEMO_PAGES_ENABLED: flag,
		APP_URL: fc.option(fc.oneof(devUrl, productionUrl), { nil: undefined }),
		GOOGLE_CLIENT_ID: fc.oneof(clientId, fc.string().map((tail) => PRODUCTION_CLIENT + tail))
	});
	fc.assert(
		fc.property(deployment, (values) => {
			setEnv(values);
			const off = !values.DEMO_PAGES_ENABLED || values.DEMO_PAGES_ENABLED === 'false';
			const production = !values.APP_URL || /moderaty\.com/i.test(values.APP_URL) || !!values.GOOGLE_CLIENT_ID?.startsWith(PRODUCTION_CLIENT);
			const expected = off ? 404 : values.DEMO_PAGES_ENABLED !== 'true' || production ? 500 : null;
			vi.mocked(console.error).mockClear();
			for (const [file, load] of loads) {
				const result = outcome(() => load(event('/demo/channel')));
				expect('status' in result ? result.status : null, file).toBe(expected);
			}
			// A refusal is also reported on the server.
			expect(vi.mocked(console.error)).toHaveBeenCalledTimes(expected === 500 ? loads.length : 0);
		}),
		{ numRuns: 300 }
	);
});

test('the data a demo load serves is all fictional fixtures for the one demo channel', () => {
	const texts = DEMO_COMMENTS.map((comment) => comment.text);
	const channelIds = (value: unknown): unknown[] => {
		if (!value || typeof value !== 'object') return [];
		return Object.entries(value).flatMap(([key, inner]) => (key === 'channelId' ? [inner] : channelIds(inner)));
	};
	fc.assert(
		fc.property(devUrl, fc.constantFrom(...tabs), (APP_URL, tab) => {
			setEnv({ DEMO_PAGES_ENABLED: 'true', APP_URL });
			const seen = { ids: 0, queued: 0, entries: 0, tabs: 0 };
			for (const [file, load] of loads) {
				const data = load(event(tab)) as {
					ch?: { id: string };
					chs?: { id: string }[];
					pending?: number | { text: string }[];
					entries?: { commentId: string }[];
					tab?: string;
				};
				for (const id of [data.ch?.id, ...(data.chs ?? []).map((ch) => ch.id), ...channelIds(data)]) {
					if (id === undefined) continue;
					expect(id, file).toBe(DEMO_CHANNEL_ID);
					seen.ids++;
				}
				if (Array.isArray(data.pending)) {
					for (const row of data.pending) expect(texts, file).toContain(row.text);
					seen.queued += data.pending.length;
				}
				if (data.entries) {
					expect(data.entries).toHaveLength(texts.length);
					seen.entries += data.entries.length;
				}
				if (data.tab !== undefined) {
					expect(tab).toBe(data.tab === 'overview' ? '/demo/channel' : `/demo/channel/${data.tab}`);
					seen.tabs++;
				}
			}
			// The pages have something to show, so none of the checks above passed on nothing.
			for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(0);
		}),
		{ numRuns: 100 }
	);
});

test('the demo channel layout serves no other path', () => {
	setEnv({ DEMO_PAGES_ENABLED: 'true', APP_URL: 'http://localhost:5173' });
	const load = loads.find(([file]) => file === './channel/+layout.server.ts')![1];
	fc.assert(
		fc.property(fc.webPath(), (suffix) => {
			const path = `/demo/channel${suffix}`;
			const result = outcome(() => load(event(path)));
			expect('status' in result ? result.status : null).toBe(tabs.includes(new URL(path, 'http://localhost').pathname) ? null : 404);
		})
	);
});
