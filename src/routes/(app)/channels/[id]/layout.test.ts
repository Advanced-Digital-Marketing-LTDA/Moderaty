// The channel shell's load: whose channel, what of it reaches the browser, and how it fails.
import * as fc from 'fast-check';
import { error } from '@sveltejs/kit';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channels, comments, youtubeQuotaUsage } from '$lib/server/db/schema';
import { pacificDay } from '$lib/server/quota';
import { NOW, past } from '../../../../../tests/support/channelData';

import { load } from './+layout.server';

const mocks = vi.hoisted(() => ({
	env: { ...process.env } as Record<string, string | undefined>
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

const TABLES = ['moderation_actions', 'comments', 'audit_log', 'rules', 'channels', 'youtube_quota_usage'];
setupTestDb(TABLES);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

type Loaded = Awaited<ReturnType<typeof load>>;
const open = (id: string, path = `/channels/${id}`, locals: Record<string, unknown> = { user: TEST_OWNER }) =>
	load({ params: { id }, locals, url: new URL(`https://moderaty.test${path}`) } as never) as Promise<Loaded>;

const flag = fc.constantFrom(0, 1);
const token = fc.option(fc.stringMatching(/^[a-z]{8}$/).map((tail) => `secret-${tail}`));
const stored = fc.record({
	title: fc.stringMatching(/^[A-Za-z ]{1,20}$/),
	lastRunAt: fc.option(past),
	lastRunStatus: fc.constantFrom('success', 'failed', null),
	lastRunError: fc.constantFrom('quota', 'auth', null),
	lastSuccessAt: fc.option(past),
	toneLevel: fc.constantFrom(1, 2),
	protectLgbtqia: flag,
	protectWomen: flag,
	active: flag,
	nextPageToken: token,
	dryRunBoundary: fc.option(past),
	dryRunPageToken: token,
	moderationDryRunUsedAt: fc.option(past),
	createdAt: past,
	moderateRepliesSince: fc.option(past),
	replySweepBoundary: fc.option(past),
	replySweepPageToken: token,
	replySweepLastAt: fc.option(past),
	replySweepShortfall: fc.option(fc.nat(99))
});

test('the channel reaches the browser with every field the page reads and no token or credential', async () => {
	await fc.assert(
		fc.asyncProperty(stored, async (row) => {
			await wipeTables(TABLES);
			await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, refreshTokenEnc: 'secret-refresh', ...row });

			const data = await open('UC1');

			const { nextPageToken, dryRunBoundary, dryRunPageToken: _dry, moderationDryRunUsedAt, createdAt, replySweepPageToken: _reply, ...shown } = row;
			expect(data.ch).toEqual({
				...shown,
				id: 'UC1',
				scanning: nextPageToken !== null,
				dryRunScanning: dryRunBoundary !== null,
				moderationDryRunUsed: moderationDryRunUsedAt !== null,
				connectedAt: createdAt
			});
			expect(data.maintenance).toBe(false);
			expect(JSON.stringify(data)).not.toContain('secret-');
		}),
		{ numRuns: 100 }
	);
});

test('the counts are this channel’s pending comments and bans, and the tab follows the path', async () => {
	const statuses = fc.array(fc.tuple(fc.constantFrom('UC1', 'UC2'), fc.constantFrom('pending', 'approved', 'held', 'rejected')), { maxLength: 8 });
	const actions = fc.array(fc.tuple(fc.constantFrom('UC1', 'UC2'), fc.constantFrom('ban', 'reject', 'dry-run', 'hold')), { maxLength: 8 });
	const tab = fc.constantFrom('', 'rules', 'queue', 'feedback', 'log');
	await fc.assert(
		fc.asyncProperty(statuses, actions, tab, fc.constantFrom('owner', 'admin', 'member'), async (held, logged, section, orgRole) => {
			await wipeTables(TABLES);
			await testDb().db.insert(channels).values(['UC1', 'UC2'].map((id) => ({ id, userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: id, refreshTokenEnc: 'enc' })));
			for (const [index, [channelId, status]] of held.entries()) {
				await testDb().db.insert(comments).values({ id: `c${index}`, channelId, text: 't', publishedAt: NOW, status, decidedBy: 'ai' });
			}
			for (const [index, [channelId, action]] of logged.entries()) {
				await testDb().db.insert(auditLog).values({ channelId, commentId: `a${index}`, action, reason: 'r', actor: 'system' });
			}

			const data = await open('UC1', `/channels/UC1${section && `/${section}`}`, { user: { ...TEST_OWNER, orgRole } });

			expect(data.pending).toBe(held.filter(([id, status]) => id === 'UC1' && status === 'pending').length);
			expect(data.banned).toBe(logged.filter(([id, action]) => id === 'UC1' && action === 'ban').length);
			expect(data.tab).toBe(section || 'overview');
			expect(data.orgRole).toBe(orgRole);
		}),
		{ numRuns: 100 }
	);
});

test('reply checks read as paused exactly on a Pacific day with a quota refusal', async () => {
	await wipeTables(TABLES);
	await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 't', refreshTokenEnc: 'enc' });
	const day = 24 * 3_600_000;
	await fc.assert(
		fc.asyncProperty(fc.oneof(fc.constant(0), fc.integer({ min: -2, max: 1 })), fc.boolean(), fc.oneof(fc.constant(0), fc.nat()), async (offset, refused, units) => {
			await wipeTables(['youtube_quota_usage']);
			const stamped = pacificDay(Date.parse(NOW) + offset * day);
			await testDb().db.insert(youtubeQuotaUsage).values({ day: stamped, units, exhaustedAt: refused ? NOW : null });

			const data = await open('UC1');

			expect(data.replyPause).toBe(refused && offset === 0 ? 'paused-quota-today' : null);
		}),
		{ numRuns: 100 }
	);
});

test('only the channel’s team can open it, and an outage is answered without asking who is there', async () => {
	await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: 'org-2', title: 't', refreshTokenEnc: 'enc' });
	await expect(open('UC1')).rejects.toMatchObject({ status: 404 });
	await expect(open('UCmissing')).rejects.toMatchObject({ status: 404 });
	await expect(open('UC1', '/channels/UC1', { user: null })).rejects.toMatchObject({ status: 401 });
	await fc.assert(
		fc.asyncProperty(fc.stringMatching(/^UC[A-Za-z0-9]{1,10}$/), fc.constantFrom('', 'rules', 'queue', 'feedback', 'log'), async (id, section) => {
			const data = await open(id, `/channels/${id}${section && `/${section}`}`, { user: null, dbDown: true });
			expect(data).toMatchObject({ ch: { id, title: '' }, maintenance: true, pending: 0, banned: 0, orgRole: null, tab: section || 'overview' });
		})
	);
});

test('a database failure part-way degrades to maintenance and is logged, while a deliberate HTTP error passes through', async () => {
	await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 't', refreshTokenEnc: 'enc' });
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	const select = testDb().db.select.bind(testDb().db) as (...args: unknown[]) => unknown;
	const failFrom = (nth: number, failure: () => never) => {
		let calls = 0;
		return vi.spyOn(testDb().db, 'select').mockImplementation(((...args: unknown[]) => (++calls >= nth ? failure() : select(...args))) as never);
	};
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.string(), async (nth, message) => {
			log.mockClear();
			const spy = failFrom(nth, () => {
				throw new Error(message);
			});
			const data = await open('UC1');
			spy.mockRestore();
			expect(data).toMatchObject({ maintenance: true, ch: { id: 'UC1' } });
			expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message }));
		}),
		{ numRuns: 100 }
	);
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.integer({ min: 400, max: 599 }), async (nth, status) => {
			log.mockClear();
			const spy = failFrom(nth, () => error(status, 'deliberate'));
			await expect(open('UC1')).rejects.toMatchObject({ status });
			spy.mockRestore();
			expect(log).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});
