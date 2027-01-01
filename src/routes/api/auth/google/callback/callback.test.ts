// What the channel-connect callback does with a good grant, against the real
// database: which channels it lists and which rows it may write.

import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: {
		GOOGLE_CLIENT_ID: 'client-id',
		GOOGLE_CLIENT_SECRET: 'client-secret',
		APP_URL: 'http://localhost:5173',
		ENCRYPTION_KEY: 'test-encryption-key'
	} as Record<string, string | undefined>
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { makeCookiesWithState } from '$lib/server/testcookies';
import * as channelConnect from '$lib/server/channelConnect';
import { createChannelState, readPendingChannelPick } from '$lib/server/channelConnect';
import { decrypt } from '$lib/server/crypto';
import { readPendingStates } from '$lib/server/oauthState';
import { channels } from '$lib/server/db/schema';
import { GET as authCallback } from './+server';

setupTestDb(['channels']);

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

type Outcome = { status: number; location?: string; body?: { message: string } };

/** Stubs a good token exchange and the given pages of the channel listing, then runs the callback. */
async function connect(grant: { accessToken: string; refreshToken: string }, page: (call: number) => unknown, pending: string[] = []) {
	const listed: { url: URL; init: RequestInit }[] = [];
	const exchanged: Record<string, string>[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init: RequestInit) => {
			const url = new URL(String(input));
			if (url.href === 'https://oauth2.googleapis.com/token') {
				exchanged.push(Object.fromEntries(new URLSearchParams(String(init.body))));
				return new Response(
					JSON.stringify({ access_token: grant.accessToken, refresh_token: grant.refreshToken }),
					{ status: 200 }
				);
			}
			listed.push({ url, init });
			return new Response(JSON.stringify(page(listed.length - 1)), { status: 200 });
		})
	);
	const state = createChannelState(TEST_OWNER.id);
	const cookies = makeCookiesWithState(...pending, state);
	const url = new URL('http://localhost:5173/api/auth/google/callback?code=code');
	url.searchParams.set('state', state);
	const result: Outcome | undefined = await authCallback({ url, cookies, locals: { user: TEST_OWNER } } as never).then(
		() => undefined,
		(thrown: Outcome) => thrown
	);
	return { result: result!, cookies, state, listed, exchanged };
}

const channelRows = () => testDb().db.select().from(channels).orderBy(channels.id).all();
const textArb = fc.string({ minLength: 1, maxLength: 20 });
const grantArb = fc.record({ accessToken: textArb, refreshToken: textArb });

test('every valid channel on every followed page is offered, and only a lone one is connected', async () => {
	const validArb = fc.record(
		{ id: textArb, snippet: fc.record({ title: fc.oneof(fc.string(), fc.integer()) }, { requiredKeys: [] }) },
		{ requiredKeys: ['id'] }
	);
	const malformedArb = fc.oneof(
		fc.constant(null),
		textArb,
		fc.record({ id: fc.oneof(fc.integer(), fc.constant(''), fc.constant(undefined)) })
	);
	const itemsArb = fc.option(fc.array(fc.oneof(validArb, malformedArb), { maxLength: 3 }), { nil: undefined });
	const pagesArb = fc.oneof(
		// A listing that ends: some pages, the last with no usable token.
		fc.record({
			pages: fc.array(itemsArb, { minLength: 1, maxLength: 12 }),
			end: fc.constantFrom(undefined, '', 123, null)
		}),
		// One that never does.
		fc.record({ pages: fc.array(itemsArb, { minLength: 1, maxLength: 2 }), end: fc.constant('loop' as const) })
	);

	await fc.assert(
		fc.asyncProperty(pagesArb, grantArb, async ({ pages, end }, grant) => {
			await wipeTables(['channels']);
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			logged.mockClear();
			const endless = end === 'loop';
			const page = (call: number) => ({
				items: pages[call % pages.length],
				nextPageToken: endless || call < pages.length - 1 ? `page-${call + 1}` : end
			});

			const { result, cookies, state, listed, exchanged } = await connect(grant, page);

			// The code is exchanged against this flow's own callback, not the sign-in one.
			expect(exchanged).toEqual([
				{
					code: 'code',
					client_id: 'client-id',
					client_secret: 'client-secret',
					redirect_uri: 'http://localhost:5173/api/auth/google/callback',
					grant_type: 'authorization_code'
				}
			]);

			const followed = Math.min(endless ? 10 : pages.length, 10);
			expect(listed.map((request) => request.url.searchParams.get('pageToken'))).toEqual(
				Array.from({ length: followed }, (_, i) => (i === 0 ? null : `page-${i}`))
			);
			for (const { url, init } of listed) {
				expect(url.origin + url.pathname).toBe('https://www.googleapis.com/youtube/v3/channels');
				expect(url.searchParams.get('part')).toBe('snippet');
				expect(url.searchParams.get('mine')).toBe('true');
				expect(url.searchParams.get('maxResults')).toBe('50');
				expect(init.headers).toEqual({ Authorization: `Bearer ${grant.accessToken}` });
			}

			const items = Array.from({ length: followed }, (_, i) => pages[i % pages.length] ?? []).flat();
			const found = items.flatMap((item) => {
				const { id, snippet } = (typeof item === 'object' && item !== null ? item : {}) as {
					id?: unknown;
					snippet?: { title?: unknown };
				};
				if (typeof id !== 'string' || !id) return [];
				return [{ id, title: typeof snippet?.title === 'string' ? snippet.title : 'Untitled channel' }];
			});
			const said = logged.mock.calls.map((call) => call.join(' '));
			const skipped = items.length - found.length;
			const truncated = endless || pages.length > 10;
			expect(said).toHaveLength((skipped > 0 ? 1 : 0) + (truncated ? 1 : 0));
			for (const line of said) expect(line).toMatch(/\S/);
			if (skipped > 0) expect(said.join('\n')).toMatch(new RegExp(`skipped ${skipped} `));

			const parked = readPendingChannelPick(cookies as never, state, TEST_OWNER.id);
			if (found.length === 0) {
				expect(result.status).toBe(400);
				expect(result.body?.message).toMatch(/\S/);
				expect(parked).toBeNull();
				expect(await channelRows()).toEqual([]);
			} else if (found.length === 1) {
				expect(result).toMatchObject({ status: 302, location: '/dashboard' });
				expect(parked).toBeNull();
				expect(await channelRows()).toMatchObject(found);
			} else {
				expect(result).toMatchObject({ status: 302, location: `/connect-channel?state=${encodeURIComponent(state)}` });
				expect(parked).toEqual({ refreshToken: grant.refreshToken, channels: found });
				expect(await channelRows()).toEqual([]);
			}
		})
	);
});

test('connecting takes over a channel only inside the same team, and spends the state once it is stored', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({
				owner: fc.constantFrom('nobody', 'me', 'teammate', 'orphan', 'another team'),
				count: fc.constantFrom(1, 2),
				writeFails: fc.boolean(),
				title: textArb,
				oldActive: fc.constantFrom(0, 1),
				pending: fc.uniqueArray(textArb, { maxLength: 4 })
			}),
			grantArb,
			async ({ owner, count, writeFails, title, oldActive, pending }, grant) => {
				await wipeTables(['channels']);
				vi.restoreAllMocks();
				const { db } = testDb();
				const stored = { title: 'Old title', refreshTokenEnc: 'old', active: oldActive, cursor: '2020-01-01' };
				await db.insert(channels).values({ ...stored, id: 'bystander', userId: 'user-9', orgId: 'org-9' });
				if (owner !== 'nobody') {
					await db.insert(channels).values({
						...stored,
						id: 'UC',
						userId: owner === 'me' ? TEST_OWNER.id : owner === 'orphan' ? null : 'user-2',
						orgId: owner === 'another team' ? 'org-2' : owner === 'orphan' ? null : TEST_OWNER.orgId
					});
				}
				const before = await channelRows();
				if (writeFails) {
					const write = count === 1 ? 'upsertChannelConnection' : 'parkPendingChannelPick';
					vi.spyOn(channelConnect, write).mockImplementation((() => {
						throw new Error('write failed');
					}) as never);
				}
				const listing = { items: [{ id: 'UC', snippet: { title } }, { id: 'UC-2' }].slice(0, count) };

				const { result, cookies, state } = await connect(grant, () => listing, pending);

				if (writeFails) {
					expect(result).toBeInstanceOf(Error);
					expect(readPendingStates(cookies as never)).toContain(state);
					expect(await channelRows()).toEqual(before);
				} else {
					expect(readPendingStates(cookies as never)).toEqual(pending);
					if (count === 2) {
						expect(result.status).toBe(302);
						expect(await channelRows()).toEqual(before);
					} else {
						const after = await channelRows();
						if (owner === 'another team') {
							expect(result.status).toBe(409);
							expect(result.body?.message).toMatch(/\S/);
							expect(after).toEqual(before);
						} else {
							expect(result).toMatchObject({ status: 302, location: '/dashboard' });
							const row = after.find((channel) => channel.id === 'UC')!;
							expect(row).toMatchObject({ userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title, active: 1 });
							expect(decrypt(row.refreshTokenEnc)).toBe(grant.refreshToken);
							// A new connection scans from now on; taking over an old one keeps its place.
							expect(row.cursor).toBe(owner === 'nobody' ? row.createdAt : stored.cursor);
							expect(after.find((channel) => channel.id === 'bystander')).toEqual(before.find((c) => c.id === 'bystander'));
						}
					}
				}
			}
		)
	);
});
