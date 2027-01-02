import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { env as testEnv } from '$lib/server/testEnv';

import {
	DEMO_CHANNEL_ID,
	DEMO_CHANNEL_TITLE,
	DEMO_COMMENTS,
	demoAppLayoutData,
	demoChannelLayoutData,
	demoChannelTab,
	demoDashboardData,
	demoLogData,
	demoQueueData,
	demoRulesData
} from './fixtures';
import { isoTimestampArb } from '../testarbitraries';

// MD-110: the demo renders the real pages, so the DRY_RUN banner follows this server's real DRY_RUN.
vi.mock('$env/dynamic/private', () => import('$lib/server/testEnv'));

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const STATUSES = ['pending', 'held', 'rejected', 'deleted', 'approved'];
const TABS = { '/demo/channel': 'overview', '/demo/channel/queue': 'queue', '/demo/channel/rules': 'rules', '/demo/channel/log': 'log' } as const;
const AUDIT_FOR_STATUS: Record<string, string[]> = { pending: ['queue'], held: ['hold'], rejected: ['reject', 'ban'], deleted: ['delete'], approved: ['approve'] };
const SCORE = /^(ai|tone) score 0\.\d\d$/;

const count = (status: string) => DEMO_COMMENTS.filter((c) => c.status === status).length;
const BAN_COUNT = DEMO_COMMENTS.filter((c) => c.auditAction === 'ban').length;
const commentOf = (id: string) => DEMO_COMMENTS.find((c) => `demo-comment-${c.key}` === id);

/** Any moment the demo may be opened. */
const momentArb = isoTimestampArb.map((iso) => Date.parse(iso));

/** Newest first, all within the three days that the demo channel was read. */
function expectRecentFirst(times: string[], now: number) {
	const instants = times.map((time) => Date.parse(time));
	expect(instants).toEqual([...instants].sort((a, b) => b - a));
	for (const instant of instants) {
		expect(instant).toBeLessThan(now);
		expect(instant).toBeGreaterThanOrEqual(now - THREE_DAYS_MS);
	}
}

test('the fixture covers every status column, at least one ban, and stays within comment limits', () => {
	fc.assert(fc.property(momentArb, (now) => {
		const { stats, bans } = demoDashboardData(now);
		expect(stats.filter(({ n }) => n > 0).map(({ status }) => status).sort()).toEqual([...STATUSES].sort());
		expect(bans[0].n).toBeGreaterThan(0);
		const { entries } = demoLogData(now);
		expect(new Set(entries.map((entry) => entry.commentId)).size).toBe(DEMO_COMMENTS.length);
		for (const { commentId, action } of entries) {
			const { status, text } = commentOf(commentId)!;
			expect(AUDIT_FOR_STATUS[status]).toContain(action);
			expect(text.length).toBeGreaterThan(0);
			expect(text.length).toBeLessThanOrEqual(500);
		}
	}));
});

test('the app shell shows one demo owner in one org, never in maintenance', () => {
	fc.assert(
		fc.property(fc.constantFrom('true', 'false', undefined), (dryRun) => {
			testEnv.DRY_RUN = dryRun;
			const data = demoAppLayoutData();
			expect(data.maintenance).toBe(false);
			expect(data.user).toMatchObject({ orgRole: 'owner' });
			expect(data.orgs).toEqual([{ orgId: data.user.orgId, name: data.user.orgName, role: 'owner' }]);
			delete testEnv.DRY_RUN;
		}),
		{ numRuns: 100 }
	);
});

test('the dashboard shows one healthy channel, checked minutes ago, with the counts of its comments', () => {
	fc.assert(fc.property(momentArb, (now) => {
		const data = demoDashboardData(now);
		expect(data).toMatchObject({ maintenance: false, bans: [{ channelId: DEMO_CHANNEL_ID, n: BAN_COUNT }] });
		expect(data.chs).toHaveLength(1);
		expect(data.chs[0]).toMatchObject({ id: DEMO_CHANNEL_ID, title: DEMO_CHANNEL_TITLE, active: 1, lastRunStatus: 'success', lastRunError: null, scanning: false });
		const age = now - Date.parse(data.chs[0].lastRunAt);
		expect(age).toBeGreaterThan(0);
		expect(age).toBeLessThan(15 * 60_000);
		expect(data.chs[0].lastSuccessAt).toBe(data.chs[0].lastRunAt);
		expect(data.stats.map(({ status, n }) => [status, n]).sort()).toEqual(STATUSES.map((status) => [status, count(status)]).sort());
		for (const { channelId } of data.stats) expect(channelId).toBe(DEMO_CHANNEL_ID);
	}));
});

test('each demo address opens its own tab, and no other address has one', () => {
	const paths = Object.keys(TABS) as (keyof typeof TABS)[];
	fc.assert(
		fc.property(fc.constantFrom(...paths), fc.stringMatching(/^[a-z/]{1,10}$/), (path, tail) => {
			expect(demoChannelTab(path)).toBe(TABS[path]);
			const longer = path + tail;
			if (!paths.some((known) => known === longer)) expect(demoChannelTab(longer)).toBeUndefined();
			expect(demoChannelTab(path.replace('/demo', ''))).toBeUndefined();
		})
	);
});

test('the channel page carries its tab and the same counts as its comments', () => {
	fc.assert(fc.property(momentArb, (now) => {
		for (const tab of Object.values(TABS)) {
			const data = demoChannelLayoutData(now, tab);
			expect(data).toMatchObject({ tab, pending: count('pending'), banned: BAN_COUNT, maintenance: false, orgRole: 'owner' });
			expect(data.ch).toMatchObject({ id: DEMO_CHANNEL_ID, title: DEMO_CHANNEL_TITLE, active: 1, lastRunStatus: 'success', scanning: false, dryRunScanning: false });
		}
	}));
});

test('the queue lists every comment that waits for review and no other, each already held with a score', () => {
	fc.assert(fc.property(momentArb, (now) => {
		const { ch, pending } = demoQueueData(now);
		expect(ch).toEqual({ id: DEMO_CHANNEL_ID, title: DEMO_CHANNEL_TITLE });
		expect(pending).toHaveLength(count('pending'));
		expect(new Set(pending.map(({ id }) => id)).size).toBe(pending.length);
		expectRecentFirst(pending.map((row) => row.publishedAt), now);
		for (const row of pending) {
			expect(commentOf(row.id)?.status).toBe('pending');
			expect(row).toMatchObject({ holdState: 'completed', isReply: false, reason: expect.stringMatching(SCORE) });
		}
	}));
});

test('the log has one entry without an author for each comment, and a rule named there is on the rules page and matches the comment', () => {
	fc.assert(fc.property(momentArb, (now) => {
		const data = demoLogData(now);
		const { rs, handles } = demoRulesData(now);
		expect(handles).toEqual([]);
		for (const rule of rs) {
			expect(rule.channelId).toBe(DEMO_CHANNEL_ID);
			expect(Date.parse(rule.createdAt)).toBeLessThan(now);
		}
		expect(data).toMatchObject({ recovery: [], dispatches: [], canRecover: true, nextCursor: null, hasPrev: false });
		expect(new Set(data.entries.map((e) => e.id)).size).toBe(data.entries.length);
		expect(data.entries.map((e) => e.commentId).sort()).toEqual(DEMO_COMMENTS.map((c) => `demo-comment-${c.key}`).sort());
		expectRecentFirst(data.entries.map((e) => e.createdAt), now);
		const used = new Set<number>();
		for (const entry of data.entries) {
			const comment = commentOf(entry.commentId)!;
			expect(entry).toMatchObject({ channelId: DEMO_CHANNEL_ID, action: comment.auditAction, actor: 'system', text: null, authorHandle: null, undoable: null, isReply: false });
			const rule = rs.find((r) => entry.reason === `rule #${r.id} (${r.type}: ${r.pattern})`);
			if (!rule) {
				expect(entry.reason).toMatch(SCORE);
				continue;
			}
			used.add(rule.id);
			expect(comment.text.toLowerCase()).toContain(rule.pattern);
			expect(rule.action).toBe(comment.auditAction);
		}
		expect(used.size).toBe(rs.length);
	}));
});

test('the demo carries the real dry-run setting of its server', () => {
	fc.assert(
		fc.property(fc.boolean(), momentArb, (dryRun, now) => {
			testEnv.DRY_RUN = String(dryRun);
			expect(demoDashboardData(now).dryRunDeployment).toBe(dryRun);
			expect(demoChannelLayoutData(now, 'queue').dryRunDeployment).toBe(dryRun);
			delete testEnv.DRY_RUN;
		}),
		{ numRuns: 100 }
	);
});
