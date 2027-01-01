import * as fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { TEST_OWNER, setupTestDb, statementSql, testDb, wipeTables } from '$lib/server/testdb';
import { auditLog, channels, comments } from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';

import { load } from './+page.server';

const TABLES = ['audit_log', 'channels', 'comments'];
setupTestDb(TABLES);

const LOG_URL = new URL('http://localhost/channels/UC1/log');
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();

async function seedChannels() {
	await wipeTables(TABLES);
	await testDb().db.insert(channels).values([
		{ id: 'UC1', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 'Ch', refreshTokenEnc: 'refresh-token-mine' },
		{ id: 'UCtheirs', userId: TEST_OWNER.id, orgId: 'org-2', title: 'Theirs', refreshTokenEnc: 'refresh-token-theirs' }
	]);
}

const loadPage = (url = LOG_URL, orgRole = 'owner') => load({ params: { id: 'UC1' }, locals: { user: { ...TEST_OWNER, orgRole } }, url } as never);

function withParam(name: string, value: string) {
	const url = new URL(LOG_URL);
	url.searchParams.set(name, value);
	return url;
}

type AuditRow = typeof auditLog.$inferInsert & { createdAt: string };
type Logged = AuditRow & { id: number };

async function seedAudit(rows: AuditRow[]): Promise<Logged[]> {
	if (!rows.length) return [];
	const ids = await testDb().db.insert(auditLog).values(rows).returning({ id: auditLog.id });
	return rows.map((row, index) => ({ ...row, id: ids[index].id }));
}

const newestFirst = (a: Logged, b: Logged) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id;

/** The actions that settle a human decision; only these make a recorded claim valid. */
const SETTLING = ['approve', 'restore', 'delete', 'reject', 'ban'];

interface Decided {
	status: string;
	token: string | null;
	state: 'in_flight' | 'uncertain' | null;
	claim: string | null;
}

/** What the log may offer to reverse, stated from the rules and not from the query. */
function undoable(comment: Decided | undefined, action: string, latest: boolean) {
	if (comment && (comment.token !== null || comment.state !== null)) return null;
	if (comment?.status === 'restoring' && comment.claim !== 'restore') return null;
	if (!latest || (comment && !['held', 'rejected', 'restoring'].includes(comment.status))) return null;
	if (action === 'hold' || action === 'reject') return 'full';
	return action === 'ban' ? 'comment-only' : null;
}

const minute = fc.nat(4);
const actor = fc.constantFrom('system', 'user');

const storedComment = fc.record({
	status: fc.constantFrom('pending', 'approved', 'held', 'rejected', 'deleted', 'restoring'),
	dispatch: fc.oneof(
		{ weight: 3, arbitrary: fc.constant({ token: null, state: null }) },
		{ weight: 2, arbitrary: fc.record({ token: fc.constantFrom(null, 'dispatch-owner-secret'), state: fc.constantFrom(null, 'in_flight' as const, 'uncertain' as const) }) }
	),
	reply: fc.boolean(),
	claim: fc.option(fc.record({
		action: fc.constantFrom(...SETTLING, 'hold', 'queue'),
		sameComment: fc.boolean(),
		actor,
		minute
	}))
});

const logged = fc.record({
	target: fc.nat(4),
	channel: fc.constantFrom('UC1', 'UC1', 'UC1', 'UCtheirs'),
	action: fc.constantFrom('hold', 'reject', 'ban', 'delete', 'approve', 'queue', 'dry-run', 'restore'),
	actor,
	minute,
	text: fc.option(fc.stringMatching(/^[a-z ]{1,20}$/))
});

const history = {
	stored: fc.array(fc.option(storedComment, { freq: 4 }), { minLength: 1, maxLength: 5 }),
	entries: fc.array(logged, { maxLength: 12 })
};

type Stored = typeof storedComment extends fc.Arbitrary<infer T> ? T : never;
type Entry = typeof logged extends fc.Arbitrary<infer T> ? T : never;

async function seedHistory(stored: (Stored | null)[], entries: Entry[]) {
	await seedChannels();
	const rows = await seedAudit(entries.map(({ target, channel, action, actor, minute, text }) => ({
		channelId: channel, commentId: `c${target}`, action, actor, reason: 'test', text, createdAt: at(minute)
	})));
	const known = new Map<string, Decided & { text: string; reply: boolean; intentId: number | null }>();
	for (const [index, comment] of stored.entries()) {
		if (!comment) continue;
		const id = `c${index}`;
		const { status, dispatch, reply, claim } = comment;
		await testDb().db.insert(comments).values({ id, channelId: 'UC1', text: `text of ${id}`, publishedAt: at(0), status, decidedBy: 'human',
			parentId: reply ? 'parent' : null, humanDispatchToken: dispatch.token, humanDispatchState: dispatch.state });
		let intentId: number | null = null;
		if (claim) {
			const [intent] = await seedAudit([{ channelId: 'UC1', commentId: claim.sameComment ? id : 'another', action: claim.action, actor: claim.actor, reason: 'claim', text: null, createdAt: at(claim.minute) }]);
			rows.push(intent);
			intentId = intent.id;
			await testDb().db.update(comments).set({ restoreIntentId: intent.id }).where(eq(comments.id, id));
		}
		const verified = claim?.sameComment && claim.actor === 'user' && SETTLING.includes(claim.action);
		known.set(id, { status, ...dispatch, reply, claim: verified ? claim.action : null, intentId, text: `text of ${id}` });
	}
	return { rows: rows.filter((row) => row.channelId === 'UC1').toSorted(newestFirst), known };
}

test('the log lists this channel’s entries newest first, offering Undo only where the latest action can be reversed', async () => {
	await fc.assert(
		fc.asyncProperty(history.stored, history.entries, async (stored, entries) => {
			const { rows, known } = await seedHistory(stored, entries);

			const result = await loadPage();

			expect(result.entries.map(({ id, commentId, action, createdAt, text, undoable, isReply }) => ({ id, commentId, action, createdAt, text, undoable, isReply }))).toEqual(
				rows.map((row) => ({
					id: row.id, commentId: row.commentId, action: row.action, createdAt: row.createdAt, text: row.text,
					// The first row of a comment in newest-first order is its latest action.
					undoable: undoable(known.get(row.commentId), row.action, rows.find((other) => other.commentId === row.commentId) === row),
					isReply: row.action !== 'dry-run' && (known.get(row.commentId)?.reply ?? false)
				}))
			);
			// Only what the page renders: never the channel credential or the dispatch owner token.
			expect(result.ch).toEqual({ id: 'UC1', title: 'Ch' });
			expect(JSON.stringify(result)).not.toMatch(/refresh-token|dispatch-owner-secret/);
		}),
		{ numRuns: 100 }
	);
});

test('pending writes and unverified claims stay visible, and only an owner may recover them', async () => {
	await fc.assert(
		fc.asyncProperty(history.stored, history.entries, fc.constantFrom('owner', 'member'), async (stored, entries, role) => {
			const { known } = await seedHistory(stored, entries);
			const storedComments = () => testDb().db.select().from(comments).all();
			const before = await storedComments();

			const result = await loadPage(LOG_URL, role);

			// Looking at the log settles nothing.
			expect(await storedComments()).toEqual(before);
			const all = [...known];
			const dispatching = ([, c]: (typeof all)[number]) => c.token !== null || c.state !== null;
			expect(result.dispatches).toEqual(all.filter(dispatching).map(([id, c]) => ({ id, text: c.text, state: c.state === 'in_flight' ? 'in_flight' : 'uncertain' })));
			expect(result.recovery).toEqual(
				all.filter((entry) => entry[1].status === 'restoring' && entry[1].claim === null && !dispatching(entry))
					.map(([id, c]) => ({ id, text: c.text, restoreIntentId: c.intentId }))
			);
			expect(result.canRecover).toBe(role === 'owner');
		}),
		{ numRuns: 100 }
	);
});

test('blocked lists page independently with bounded payloads and visible continuations', async () => {
	const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(3, '0')}`);
	const row = (id: string, status: string, state: 'uncertain' | null) => ({ id, channelId: 'UC1', text: 't', publishedAt: at(0), status, decidedBy: 'human', humanDispatchState: state, humanDispatchToken: state && 'dispatch-owner-secret' });

	async function walk(name: 'Dispatch' | 'Recovery') {
		const pages: string[][] = [];
		let url = withParam('keep', 'yes');
		for (;;) {
			const result = await loadPage(url);
			// No page of either list carries the owner's write token.
			expect(JSON.stringify(result)).not.toContain('dispatch-owner-secret');
			pages.push((name === 'Dispatch' ? result.dispatches : result.recovery).map((entry) => entry.id));
			const first = result[`first${name}Href`];
			expect(first).toBe(pages.length === 1 ? null : `${LOG_URL.pathname}?keep=yes`);
			const next = result[`next${name}Href`];
			if (next === null) return pages;
			url = new URL(next, LOG_URL);
			expect(url.searchParams.get('keep')).toBe('yes');
		}
	}

	// Half the draws sit on the page boundary.
	const count = fc.oneof(fc.integer({ min: 0, max: 230 }), fc.constantFrom(99, 100, 101));
	await fc.assert(
		fc.asyncProperty(count, count, async (dispatching, blocked) => {
			await seedChannels();
			const sent = ids('d', dispatching);
			const claims = ids('r', blocked);
			// Both sit past every other row, so past the first page of a long list.
			const rows = [
				...sent.map((id) => row(id, 'approved', 'uncertain')),
				...claims.map((id) => row(id, 'restoring', null)),
				row('z-dispatch', 'held', 'uncertain'),
				row('z-restore', 'restoring', null)
			];
			// Publication runs against id order: the lists page by id.
			await testDb().db.insert(comments).values(rows.map((entry, index) => ({ ...entry, publishedAt: at(rows.length - index) })));
			const [intent] = await seedAudit([{ channelId: 'UC1', commentId: 'z-restore', action: 'restore', actor: 'user', reason: 'claim', createdAt: at(0) }]);
			await testDb().db.update(comments).set({ restoreIntentId: intent.id }).where(eq(comments.id, 'z-restore'));
			await seedAudit(['z-dispatch', 'z-restore'].map((commentId) => ({ channelId: 'UC1', commentId, action: 'hold', actor: 'system', reason: 'test', createdAt: at(1) })));

			const dispatchPages = await walk('Dispatch');
			const recoveryPages = await walk('Recovery');

			expect(dispatchPages.flat()).toEqual([...sent, 'z-dispatch']);
			expect(dispatchPages.slice(0, -1).map((page) => page.length)).toEqual(dispatchPages.slice(0, -1).map(() => 100));
			expect(recoveryPages.flat()).toEqual(claims);
			for (const page of [...dispatchPages, ...recoveryPages]) expect(page.length).toBeLessThanOrEqual(100);
			// Undo follows the comment's own claim, whichever page of a list it is on.
			const offered = (await loadPage()).entries.filter((entry) => entry.action === 'hold').map((entry) => [entry.commentId, entry.undoable]);
			expect(Object.fromEntries(offered)).toEqual({ 'z-dispatch': null, 'z-restore': 'full' });
		}),
		{ numRuns: 100 }
	);
});

test('following the cursor visits every entry once, newest first, even while new ones arrive', async () => {
	const actions = ['hold', 'approve', 'reject', 'restore', 'ban', 'delete'];
	await fc.assert(
		fc.asyncProperty(
			// Each is drawn at its edge often: one full page exactly and one over, all ties and almost none.
			fc.oneof(fc.integer({ min: 150, max: 450 }), fc.constantFrom(200, 201)),
			fc.oneof(fc.integer({ min: 1, max: 90 }), fc.constantFrom(1, 90)),
			fc.oneof(fc.integer({ min: 1, max: 997 }), fc.constantFrom(1, 7)),
			fc.oneof(fc.integer({ min: 40, max: 120 }), fc.constant(40)),
			async (count, times, step, pool) => {
				await seedChannels();
				// Few distinct times in a scrambled order: ties and out-of-order clocks.
				const rows = (await seedAudit(Array.from({ length: count }, (_, index) => ({
					channelId: 'UC1', commentId: `c${index % pool}`, action: actions[(index * 7) % actions.length], actor: 'system', reason: 'test', createdAt: at((index * step) % times)
				})))).toSorted(newestFirst);

				const seen: [number, string | null][] = [];
				let url = LOG_URL;
				for (let number = 0; ; number++) {
					const result = await loadPage(url);
					expect(result.hasPrev).toBe(number > 0);
					expect(result.entries).toHaveLength(Math.min(200, count - seen.length));
					seen.push(...result.entries.map((entry): [number, string | null] => [entry.id, entry.undoable]));
					// A cursor exactly while older entries remain: no empty last page.
					expect(result.nextCursor === null).toBe(seen.length === count);
					if (!result.nextCursor) break;
					url = withParam('before', result.nextCursor);
					await seedAudit([{ channelId: 'UC1', commentId: `new${number}`, action: 'approve', actor: 'system', reason: 'test', createdAt: at(100_000) }]);
				}

				// Latest is judged against the whole log, not against the page an entry is on.
				expect(seen).toEqual(rows.map((row) => [row.id, undoable(undefined, row.action, rows.find((other) => other.commentId === row.commentId) === row)]));
			}
		),
		{ numRuns: 100 }
	);
});

test('a cursor that is not the exact stored form is refused', async () => {
	await seedChannels();
	const malformed = fc.oneof(
		fc.string(),
		fc.tuple(fc.string(), fc.nat()).map(([time, id]) => `${time}|${id}`),
		fc.date({ min: new Date(0), max: new Date('2100-01-01'), noInvalidDate: true }).chain((date) =>
			fc.constantFrom(
				`${date.toUTCString()}|5`,
				`${date.toISOString().slice(0, 10)}|5`,
				`${date.toISOString().replace('Z', '+02:00')}|5`,
				`${date.toISOString()}|-1`,
				`${date.toISOString()}|1.5`,
				`${date.toISOString()}|`,
				date.toISOString()
			)
		)
	).filter((cursor) => !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\|\d{1,15}$/.test(cursor));

	await fc.assert(
		fc.asyncProperty(malformed, async (cursor) => {
			await expect(loadPage(withParam('before', cursor))).rejects.toMatchObject({ status: 400 });
		})
	);
});

test('the log is readable by the channel’s team only, and an outage asks the database nothing', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('org-1', 'org-2'), fc.constantFrom('org-1', 'org-2'), fc.constantFrom('user-1', 'user-2'), async (callerOrg, channelOrg, connectedBy) => {
			await wipeTables(TABLES);
			await testDb().db.insert(channels).values({ id: 'UC1', userId: connectedBy, orgId: channelOrg, title: 'Ch', refreshTokenEnc: 'enc' });
			const read = load({ params: { id: 'UC1' }, locals: { user: { ...TEST_OWNER, orgId: callerOrg } }, url: LOG_URL } as never);
			if (callerOrg === channelOrg) expect(((await read) as { ch: unknown }).ch).toEqual({ id: 'UC1', title: 'Ch' });
			else await expect(read).rejects.toMatchObject({ status: 404 });
		}),
		{ numRuns: 100 }
	);
	await expect(load({ params: { id: 'UC1' }, locals: { user: null }, url: LOG_URL } as never)).rejects.toMatchObject({ status: 401 });
	await fc.assert(
		fc.asyncProperty(fc.string(), async (id) => {
			const result = await load({ params: { id }, locals: { user: null, dbDown: true }, url: LOG_URL } as never);
			expect(result).toEqual({ ch: { id, title: '' }, entries: [], recovery: [], dispatches: [], canRecover: false, maintenance: true,
				nextDispatchHref: null, firstDispatchHref: null, nextRecoveryHref: null, firstRecoveryHref: null });
		})
	);
});

test('sparse blocked lists use bounded SQLite work through the recovery indexes', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 500, max: 3000 }), async (size) => {
			await seedChannels();
			await testDb().client.execute(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ${size})
				INSERT INTO comments (id, channel_id, text, published_at, status, decided_by)
				SELECT printf('history-%04d', i), 'UC1', 'History', '2026-01-01', 'approved', 'human' FROM n`);
			await testDb().db.insert(comments).values([
				{ id: 'invalid', channelId: 'UC1', text: 'Invalid', publishedAt: at(0), status: 'restoring', decidedBy: 'human' },
				{ id: 'uncertain', channelId: 'UC1', text: 'Unknown', publishedAt: at(0), status: 'approved', decidedBy: 'human', humanDispatchToken: 'owner', humanDispatchState: 'uncertain' }
			]);
			const client = testDb().client;
			const execute = client.execute.bind(client);
			let scans = 0;
			let steps = 0;
			// The counters add up over a statement's life, so take what this load added.
			const counters = async (sql: string) => {
				const { rows } = await execute({ sql: 'SELECT nscan, nstep FROM sqlite_stmt WHERE sql = ?', args: [sql] });
				return { count: rows.length, scans: rows.reduce((sum, row) => sum + Number(row.nscan), 0), steps: rows.reduce((sum, row) => sum + Number(row.nstep), 0) };
			};
			const spy = vi.spyOn(client, 'execute').mockImplementation(async (...args) => {
				const sql = statementSql(args[0]);
				const measured = sql.startsWith('select ') && sql.includes('from "comments"');
				const before = measured ? await counters(sql) : null;
				const result = await execute(...args);
				if (before) {
					const after = await counters(sql);
					expect(after.count).toBeGreaterThan(0);
					scans += after.scans - before.scans;
					steps += after.steps - before.steps;
				}
				return result;
			});
			try {
				const result = await loadPage();
				expect(result.dispatches).toHaveLength(1);
				expect(result.recovery).toHaveLength(1);
			} finally { spy.mockRestore(); }
			expect(scans).toBeLessThan(10);
			expect(steps).toBeGreaterThan(0);
			expect(steps).toBeLessThan(500);
		}),
		{ numRuns: 100 }
	);
});
