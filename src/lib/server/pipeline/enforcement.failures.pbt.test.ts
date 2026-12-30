// Enforcement under failure: generated runs, owner clicks and YouTube faults.
// Only the network is faked; the queue actions, enforcement and database are real.
import { eq, ne } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import { auditLog, channels, comments, moderationActions, organizations } from '$lib/server/db/schema';
import { TEST_OWNER, postForm, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { createFakeYoutube, refusal } from './fake-youtube';

vi.mock('$env/dynamic/private', () => ({ env: { DRY_RUN: 'false', GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' } }));
vi.mock('$lib/server/crypto', () => ({ decrypt: vi.fn(() => 'refresh-token') }));

import { actions } from '../../../routes/(app)/channels/[id]/queue/+page.server';
import { runEnforcement } from './enforcement';

const TABLES = ['audit_log', 'moderation_actions', 'comments', 'channels'];
setupTestDb(TABLES);

const youtube = createFakeYoutube();
beforeEach(() => {
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

type Choice = keyof typeof actions;
type Staged = 'review' | 'hold' | 'reject' | 'ban' | 'delete';
type Fault = { kind: 'ok' | 'refused' | 'lost' | 'accepted' | 'crash' } | { kind: 'override'; choice: Choice };
type Step = { kind: 'run' } | { kind: 'owner'; target: number; choice: Choice; clicks: number; tokenRefused: boolean; foreign: boolean };
type Remote = 'published' | 'heldForReview' | 'rejected' | 'deleted';

const STATUS_OF_CHOICE: Record<Choice, string> = { approve: 'approved', reject: 'rejected', ban: 'rejected', del: 'deleted' };
const STATUS_OF_STAGED: Record<Staged, string> = { review: 'pending', hold: 'pending', reject: 'rejected', ban: 'rejected', delete: 'deleted' };
const REMOTE_OF_STATUS: Record<string, Remote> = { approved: 'published', rejected: 'rejected', deleted: 'deleted' };
const TERMINAL = ['completed', 'superseded', 'failed'];

const choiceArb = fc.constantFrom<Choice>('approve', 'reject', 'del', 'ban');
const faultArb: fc.Arbitrary<Fault> = fc.oneof(
	{ weight: 5, arbitrary: fc.constantFrom('ok', 'refused', 'lost', 'accepted', 'crash').map((kind) => ({ kind }) as Fault) },
	{ weight: 2, arbitrary: choiceArb.map((choice) => ({ kind: 'override' as const, choice })) }
);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
	fc.constant<Step>({ kind: 'run' }),
	fc.record({
		kind: fc.constant('owner' as const),
		target: fc.nat(2),
		choice: choiceArb,
		clicks: fc.integer({ min: 1, max: 2 }),
		tokenRefused: fc.boolean(),
		foreign: fc.boolean()
	})
);
const worldArb = fc.record({
	staged: fc.array(fc.constantFrom<Staged>('review', 'hold', 'reject', 'ban', 'delete'), { minLength: 1, maxLength: 3 }),
	steps: fc.array(stepArb, { minLength: 1, maxLength: 5 }),
	faults: fc.array(faultArb, { maxLength: 8 })
});

async function seedChannel(channelId: string, orgId: string, userId: string | null, staged: Staged[]) {
	const { db } = testDb();
	await db.insert(channels).values({ id: channelId, orgId, userId, title: channelId, refreshTokenEnc: 'enc' });
	for (const [index, action] of staged.entries()) {
		const id = `${channelId}-comment-${index}`;
		await db.insert(comments).values({ id, channelId, text: 'text', publishedAt: '2026-06-01T00:00:00Z', status: STATUS_OF_STAGED[action], decidedBy: 'rule' });
		if (action !== 'review') await db.insert(moderationActions).values({ channelId, commentId: id, action, reason: 'rule', state: 'pending' });
	}
}

async function otherCustomerRows() {
	const { db } = testDb();
	return {
		comments: await db.select().from(comments).where(eq(comments.channelId, 'UC2')).all(),
		actions: await db.select().from(moderationActions).where(eq(moderationActions.channelId, 'UC2')).all(),
		audits: await db.select().from(auditLog).where(eq(auditLog.channelId, 'UC2')).all()
	};
}

/** Every database write fails until the current step ends, as if the process died. */
function crashableDatabase() {
	const state = { down: false };
	const db = testDb().db;
	const spies = (['transaction', 'update', 'insert', 'delete'] as const).map((method) => {
		const original = (db[method] as (...args: unknown[]) => unknown).bind(db);
		return vi.spyOn(db, method).mockImplementation(((...args: unknown[]) => {
			if (state.down) throw new Error('process died before the local save');
			return original(...args);
		}) as never);
	});
	const restore = () => {
		for (const spy of spies) spy.mockRestore();
	};
	return { state, restore };
}

function createWorld(generated: readonly Fault[], database: ReturnType<typeof crashableDatabase>) {
	// A copy: fast-check reuses the generated values while shrinking.
	const faults = [...generated];
	const remote = new Map<string, Remote>();
	// Comments whose owned write ended without a known result: only a person may resolve them.
	const paused = new Set<string>();
	const irreversible: { id: string; verb: 'del' | 'ban' }[] = [];
	const writes: string[] = [];
	const violations: string[] = [];
	const chosen = new Map<string, Set<Choice>>();
	const answered = new Map<string, Choice>();
	let faultsUsed = 0;

	async function submit(channelId: string, commentId: string, choice: Choice) {
		chosen.set(commentId, (chosen.get(commentId) ?? new Set()).add(choice));
		try {
			const result = await actions[choice]({ params: { id: channelId }, request: postForm({ commentId }), locals: { user: TEST_OWNER } } as never);
			if ('success' in result) answered.set(commentId, choice);
			return 'success' in result ? 'success' : 'failed';
		} catch (error) {
			return (error as { status?: number }).status === 404 ? 'refused' : 'failed';
		}
	}

	async function write(ids: string[], apply: () => void): Promise<Response> {
		for (const id of ids) {
			writes.push(id);
			if (paused.has(id)) violations.push(`${id} was written again after an unknown outcome`);
		}
		const owned: string[] = [];
		for (const id of ids) {
			const row = await testDb().db.select().from(comments).where(eq(comments.id, id)).get();
			if (row?.humanDispatchState === 'in_flight') owned.push(id);
		}
		const fault = faults[faultsUsed] ?? { kind: 'ok' };
		faultsUsed += 1;
		const unknown = () => {
			for (const id of owned) paused.add(id);
		};
		const gone = ids.some((id) => remote.get(id) === 'deleted');
		const succeed = () => {
			if (gone) return new Response(null, { status: 404 });
			apply();
			return new Response(null, { status: 204 });
		};
		if (fault.kind === 'refused') return refusal(403, 'forbidden');
		if (fault.kind === 'lost' || fault.kind === 'accepted') {
			if (fault.kind === 'accepted' && !gone) apply();
			unknown();
			return refusal(503, 'backendError');
		}
		const response = succeed();
		if (fault.kind === 'crash') {
			database.state.down = true;
			unknown();
		}
		if (fault.kind === 'override') await submit('UC1', ids[0], fault.choice);
		return response;
	}

	youtube.reset();
	youtube.handlers.moderation = (params) => {
		const ids = (params.get('id') as string).split(',');
		const status = params.get('moderationStatus') as Remote;
		if (params.get('banAuthor') === 'true') irreversible.push(...ids.map((id) => ({ id, verb: 'ban' as const })));
		return write(ids, () => {
			for (const id of ids) remote.set(id, status);
		});
	};
	youtube.handlers.remove = (params) => {
		const id = params.get('id') as string;
		irreversible.push({ id, verb: 'del' });
		return write([id], () => remote.set(id, 'deleted'));
	};

	return {
		remote, paused, irreversible, writes, violations, chosen, answered, submit,
		faultsUsed: () => faultsUsed,
		endOutage: () => { faults.length = 0; }
	};
}

test('failures never repeat an unknown write, lose the owner\'s decision, strand work or touch another customer', async () => {
	await testDb().db.insert(organizations).values({ id: 'org-other', name: 'Other customer' }).onConflictDoNothing();

	await fc.assert(fc.asyncProperty(worldArb, async ({ staged, steps, faults }) => {
		await wipeTables(TABLES);
		await seedChannel('UC1', TEST_OWNER.orgId, TEST_OWNER.id, staged);
		await seedChannel('UC2', 'org-other', null, ['review', 'hold', 'ban']);
		const before = await otherCustomerRows();
		const database = crashableDatabase();
		const world = createWorld(faults, database);
		const ids = staged.map((_, index) => `UC1-comment-${index}`);
		for (const id of ids) world.remote.set(id, 'published');

		async function step(current: Step) {
			const used = world.faultsUsed();
			youtube.handlers.token = current.kind === 'owner' && current.tokenRefused
				? () => refusal(400, 'invalid_grant')
				: () => ({ access_token: 'access-token', expires_in: 3599, token_type: 'Bearer' });
			try {
				if (current.kind === 'run') {
					try {
						await runEnforcement('UC1', 'access-token', undefined, null, 0);
					} catch (error) {
						// Only an injected fault may fail a run.
						if (world.faultsUsed() === used) throw error;
					}
				} else if (current.foreign) {
					// Another customer's channel, then another customer's comment through the owner's own channel.
					const foreign = `UC2-comment-${current.target}`;
					expect(await world.submit('UC2', foreign, current.choice)).toBe('refused');
					expect(await world.submit('UC1', foreign, current.choice)).toBe('refused');
				} else {
					const id = ids[current.target % ids.length];
					const results = await Promise.all(Array.from({ length: current.clicks }, () => world.submit('UC1', id, current.choice)));
					expect(results.filter((result) => result === 'success').length, 'a double click applied twice').toBeLessThanOrEqual(1);
				}
			} finally {
				database.state.down = false;
			}
		}

		try {
			for (const current of steps) await step(current);
			// The outage ends: every remaining fault is dropped and the cron keeps running.
			world.endOutage();
			for (let run = 0; run < 4; run += 1) await step({ kind: 'run' });
		} finally {
			database.restore();
		}

		expect(world.violations).toEqual([]);
		expect(youtube.unrouted).toEqual([]);
		for (const { id, verb } of world.irreversible) {
			const decided = staged[ids.indexOf(id)] === (verb === 'del' ? 'delete' : 'ban') || world.chosen.get(id)?.has(verb);
			expect(decided, `${verb} on ${id} was never decided`).toBe(true);
		}
		const rows = await testDb().db.select().from(comments).where(ne(comments.channelId, 'UC2')).all();
		const actionRows = await testDb().db.select().from(moderationActions).where(ne(moderationActions.channelId, 'UC2')).all();
		for (const row of rows) {
			if (world.paused.has(row.id)) {
				expect(row.humanDispatchState, `${row.id} released an unknown outcome`).not.toBeNull();
				continue;
			}
			const own = actionRows.filter((action) => action.commentId === row.id);
			expect(row.status, `${row.id} is stuck`).not.toBe('restoring');
			expect(row.humanDispatchState, `${row.id} is stuck`).toBeNull();
			expect(own.filter((action) => !TERMINAL.includes(action.state)), `${row.id} has unfinished work`).toEqual([]);
			const expected = REMOTE_OF_STATUS[row.status] ?? (own.some((action) => action.action === 'hold') ? 'heldForReview' : 'published');
			expect(world.remote.get(row.id), `${row.id} on YouTube differs from ${row.status}`).toBe(expected);
			const owner = world.answered.get(row.id);
			if (owner && world.remote.get(row.id) !== 'deleted') expect(row.status, `${row.id} lost the owner's decision`).toBe(STATUS_OF_CHOICE[owner]);
		}
		expect(await otherCustomerRows()).toEqual(before);
	}), { numRuns: 150 });
}, 120_000);

test('decisions submitted at the same time on one queued comment have a single winner', async () => {
	await fc.assert(fc.asyncProperty(fc.array(choiceArb, { minLength: 2, maxLength: 4 }), fc.constantFrom<Staged>('review', 'hold'), async (choices, staged) => {
		await wipeTables(TABLES);
		await seedChannel('UC1', TEST_OWNER.orgId, TEST_OWNER.id, [staged]);
		const database = crashableDatabase();
		const world = createWorld([], database);
		const id = 'UC1-comment-0';
		world.remote.set(id, 'published');
		try {
			const results = await Promise.all(choices.map((choice) => world.submit('UC1', id, choice)));
			expect(results.filter((result) => result === 'success')).toHaveLength(1);
			expect(world.writes).toEqual([id]);
			const winner = choices[results.indexOf('success')];
			const row = await testDb().db.select().from(comments).where(eq(comments.id, id)).get();
			expect(row?.status).toBe(STATUS_OF_CHOICE[winner]);
			expect(world.remote.get(id)).toBe(REMOTE_OF_STATUS[STATUS_OF_CHOICE[winner]]);
		} finally {
			database.restore();
		}
	}), { numRuns: 60 });
});
