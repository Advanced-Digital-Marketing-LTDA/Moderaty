// The dashboard's load: which team's channels and counts reach the browser, and how it fails.
import * as fc from 'fast-check';
import { error } from '@sveltejs/kit';
import { afterEach, expect, test, vi } from 'vitest';
import { env as testEnv } from '$lib/server/testEnv';
import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channels, comments } from '$lib/server/db/schema';
import { NOW, past } from '../../../../tests/support/channelData';

import { load } from './+page.server';

// MD-110: the dashboard banner flag follows DRY_RUN, set through the env mock.
vi.mock('$env/dynamic/private', () => import('$lib/server/testEnv'));

const TABLES = ['moderation_actions', 'comments', 'audit_log', 'rules', 'channels'];
setupTestDb(TABLES);

afterEach(() => {
	delete testEnv.DRY_RUN;
	vi.restoreAllMocks();
});

type Dashboard = {
	chs: ({ id: string; scanning: boolean } & Record<string, unknown>)[];
	stats: unknown[];
	bans: unknown[];
	maintenance: boolean;
	orgRole: string | null;
	dryRunDeployment?: boolean;
};
const open = (locals: Record<string, unknown> = { user: TEST_OWNER }) => load({ locals } as never) as Promise<Dashboard>;

const flag = fc.constantFrom(0, 1);
const stored = fc.record({
	id: fc.stringMatching(/^UC[A-Za-z0-9]{8}$/),
	orgId: fc.constantFrom(TEST_OWNER.orgId, 'org-2'),
	userId: fc.constantFrom(TEST_OWNER.id, 'user-2'),
	title: fc.stringMatching(/^[A-Za-z ]{1,20}$/),
	cursor: fc.option(past),
	lastRunAt: fc.option(past),
	lastRunStatus: fc.constantFrom('success', 'failed', null),
	lastSuccessAt: fc.option(past),
	lastRunError: fc.constantFrom('quota', 'token', null),
	active: flag,
	toneLevel: fc.constantFrom(1, 2),
	protectLgbtqia: flag,
	protectWomen: flag,
	nextPageToken: fc.option(fc.stringMatching(/^[a-z]{8}$/).map((tail) => `secret-${tail}`))
});
const stores = fc.uniqueArray(stored, { selector: (one) => one.id, maxLength: 4 });

async function arrange(rows: (typeof stored extends fc.Arbitrary<infer T> ? T : never)[]) {
	await wipeTables(TABLES);
	for (const row of rows) await testDb().db.insert(channels).values({ ...row, refreshTokenEnc: 'secret-refresh' });
}

test('the team’s channels, whoever connected them, reach the browser with no token or credential', async () => {
	await fc.assert(
		fc.asyncProperty(stores, async (rows) => {
			await arrange(rows);

			const data = await open();

			const mine = rows.filter((row) => row.orgId === TEST_OWNER.orgId).map(({ orgId: _org, userId: _user, nextPageToken, ...row }) => ({ ...row, scanning: nextPageToken !== null }));
			expect(data.chs.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(mine.toSorted((a, b) => a.id.localeCompare(b.id)));
			expect([data.maintenance, data.orgRole]).toEqual([false, TEST_OWNER.orgRole]);
			expect(JSON.stringify(data)).not.toContain('secret-');
		}),
		{ numRuns: 100 }
	);
});

test('comments are counted by status and bans by ban event, for the team’s channels only', async () => {
	const at = fc.nat(2);
	const held = fc.array(fc.tuple(at, fc.constantFrom('pending', 'approved', 'held', 'rejected')), { maxLength: 10 });
	const logged = fc.array(fc.tuple(at, fc.constantFrom('ban', 'reject', 'dry-run', 'hold')), { maxLength: 10 });
	await fc.assert(
		fc.asyncProperty(stores.filter((rows) => rows.length === 3), held, logged, async (rows, status, actions) => {
			await arrange(rows);
			for (const [index, [target, value]] of status.entries()) {
				await testDb().db.insert(comments).values({ id: `c${index}`, channelId: rows[target].id, text: 't', publishedAt: NOW, status: value, decidedBy: 'ai' });
			}
			for (const [index, [target, action]] of actions.entries()) {
				await testDb().db.insert(auditLog).values({ channelId: rows[target].id, commentId: `a${index}`, action, reason: 'r', actor: 'system' });
			}

			const data = await open();

			const mine = (target: number) => rows[target].orgId === TEST_OWNER.orgId;
			const tally = (keys: string[]) => new Map(keys.map((key) => [key, keys.filter((other) => other === key).length]));
			const counted = tally(status.filter(([target]) => mine(target)).map(([target, value]) => `${rows[target].id} ${value}`));
			const banned = tally(actions.filter(([target, action]) => mine(target) && action === 'ban').map(([target]) => rows[target].id));
			expect(data.stats).toHaveLength(counted.size);
			for (const [key, n] of counted) expect(data.stats).toContainEqual({ channelId: key.split(' ')[0], status: key.split(' ')[1], n });
			expect(data.bans).toHaveLength(banned.size);
			for (const [channelId, n] of banned) expect(data.bans).toContainEqual({ channelId, n });
		}),
		{ numRuns: 100 }
	);
});

test('the deployment’s dry-run flag is passed through', async () => {
	await wipeTables(TABLES);
	await fc.assert(
		fc.asyncProperty(fc.boolean(), async (dryRun) => {
			testEnv.DRY_RUN = String(dryRun);
			expect((await open()).dryRunDeployment).toBe(dryRun);
		}),
		{ numRuns: 100 }
	);
});

const MAINTENANCE = { chs: [], stats: [], bans: [], maintenance: true, orgRole: null };

test('a signed-out request is refused, while an outage is answered without asking who is there', async () => {
	// Whoever the request claims nothing about: no user, and any other locals.
	const extra = fc.dictionary(fc.stringMatching(/^x[a-z]{1,6}$/), fc.anything(), { maxKeys: 3 });
	await fc.assert(
		fc.asyncProperty(extra, fc.constantFrom(null, undefined), async (other, nobody) => {
			await expect(open({ ...other, user: nobody })).rejects.toMatchObject({ status: 401 });
			expect(await open({ ...other, user: nobody, dbDown: true })).toEqual(MAINTENANCE);
		})
	);
});

test('a database failure part-way degrades to maintenance and is logged, while a deliberate HTTP error passes through', async () => {
	await arrange([]);
	await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 't', refreshTokenEnc: 'enc' });
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	const select = testDb().db.select.bind(testDb().db) as (...args: unknown[]) => unknown;
	const failFrom = (nth: number, failure: () => never) => {
		let calls = 0;
		return vi.spyOn(testDb().db, 'select').mockImplementation(((...args: unknown[]) => (++calls >= nth ? failure() : select(...args))) as never);
	};
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.string(), async (nth, message) => {
			log.mockClear();
			const spy = failFrom(nth, () => {
				throw new Error(message);
			});
			expect(await open()).toEqual(MAINTENANCE);
			spy.mockRestore();
			expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message }));
		}),
		{ numRuns: 100 }
	);
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 400, max: 599 }), async (nth, status) => {
			log.mockClear();
			const spy = failFrom(nth, () => error(status, 'deliberate'));
			await expect(open()).rejects.toMatchObject({ status, body: { message: 'deliberate' } });
			spy.mockRestore();
			expect(log).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});
