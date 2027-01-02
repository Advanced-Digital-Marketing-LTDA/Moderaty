import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ env: { GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' } as Record<string, string | undefined> }));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/crypto', () => ({ decrypt: (enc: string) => `decrypted:${enc}` }));

import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { snapshot, submit } from '$lib/server/testactions';
import { COMMENT_STATUSES, idArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { auditLog, channels, comments, moderationActions } from '$lib/server/db/schema';
import { CLAIM_CHANNEL, commentRow, seedAudit, seedComment, seedOwnedChannel } from '$lib/server/pipeline/claim-fixtures';
import { runEnforcement } from '$lib/server/pipeline/enforcement';
import { createFakeYoutube, modelRemote, refusal } from '$lib/server/pipeline/fake-youtube';
import { actions, load } from './+page.server';

const TABLES = ['audit_log', 'moderation_actions', 'comments', 'channels', 'organizations', 'channel_allowed_handles'];
setupTestDb(TABLES);
const SECRET = 'raw provider detail';

const youtube = createFakeYoutube();
beforeEach(() => {
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	expectInformativeLogs(console.warn, console.error);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

/** What each button means: the recorded action, what YouTube then shows, and what the app then stores. */
const VERBS = {
	approve: { action: 'approve', remote: { state: 'published', banned: false }, status: 'approved', says: /^Approved/ },
	reject: { action: 'reject', remote: { state: 'rejected', banned: false }, status: 'rejected', says: /^Rejected/ },
	del: { action: 'delete', remote: { state: 'deleted', banned: false }, status: 'deleted', says: /^Deleted/ },
	ban: { action: 'ban', remote: { state: 'rejected', banned: true }, status: 'rejected', says: /banned/ }
} as const;
type Verb = keyof typeof VERBS;
const verbArb = fc.constantFrom(...(Object.keys(VERBS) as Verb[]));
const roleArb = fc.constantFrom('member', 'admin', 'owner');
const holdArb = fc.constantFrom(null, 'pending', 'dispatched', 'completed', 'superseded');

const press = (verb: Verb, commentId: string | null, over: Partial<Parameters<typeof submit>[1]> = {}) => submit(actions[verb], { id: CLAIM_CHANNEL, fields: { commentId }, ...over });
const holdOf = async (commentId: string) => (await testDb().db.select().from(moderationActions).where(eq(moderationActions.commentId, commentId)).get())?.state ?? null;

/** Queued comment `id` and an untouched neighbour, both held on YouTube. */
async function arrange(id: string, { hold = null, dryRun = 'false', ...row }: { hold?: string | null; dryRun?: string } & Partial<typeof comments.$inferInsert> = {}) {
	await wipeTables(TABLES);
	youtube.reset();
	expectInformativeLogs(console.warn, console.error);
	vi.mocked(console.warn).mockClear();
	vi.mocked(console.error).mockClear();
	mocks.env.DRY_RUN = dryRun;
	await seedOwnedChannel();
	for (const [commentId, values] of [[id, row], ['neighbour', {}]] as const) {
		await seedComment(commentId, { decidedBy: 'ai', ...values });
		if (hold) await testDb().db.insert(moderationActions).values({ commentId, channelId: CLAIM_CHANNEL, action: 'hold', reason: 'ai score 0.60', state: hold });
	}
	return modelRemote(youtube, [[id, 'heldForReview'], ['neighbour', 'heldForReview']]);
}
async function queue() {
	const { ch, pending } = await load({ params: { id: CLAIM_CHANNEL }, locals: { user: TEST_OWNER } } as never);
	expect(ch).toEqual(await testDb().db.select({ id: channels.id, title: channels.title }).from(channels).where(eq(channels.id, CLAIM_CHANNEL)).get());
	return pending.toSorted((a, b) => (a.id < b.id ? -1 : 1));
}
const neighbourOf = async () => ({ row: await commentRow('neighbour'), hold: await holdOf('neighbour') });

test('a decision needs a signed-in caller, a comment id, and a comment waiting in the team’s own channel', async () => {
	const requestArb = fc.oneof(
		fc.record({ why: fc.constantFrom('signed out', 'foreign channel', 'other channel', 'unknown', 'token held', 'state held') }),
		fc.record({ why: fc.constant('no id'), id: fc.constantFrom(null, '', '  \t') }),
		fc.record({ why: fc.constant('decided'), status: fc.constantFrom(...COMMENT_STATUSES.filter((status) => status !== 'pending')) })
	);
	await fc.assert(
		fc.asyncProperty(verbArb, fc.constantFrom('true', 'false'), requestArb, async (verb, dryRun, request) => {
			const { why } = request;
			const reserved: { humanDispatchToken?: string; humanDispatchState?: 'uncertain' } = why === 'token held' ? { humanDispatchToken: 'owner' } : why === 'state held' ? { humanDispatchState: 'uncertain' } : {};
			await arrange('c1', { dryRun, ...('status' in request ? { status: request.status } : {}), ...(why === 'other channel' ? { channelId: 'UC2' } : {}), ...reserved });
			if (why === 'foreign channel') await testDb().db.update(channels).set({ orgId: 'org-2' });
			const before = await snapshot(TABLES);
			const reply = press(verb, 'id' in request ? request.id : why === 'unknown' ? 'c-unknown' : 'c1', why === 'signed out' ? { user: null, fields: {} } : {});
			if ('id' in request) expect(await reply).toEqual({ status: 400, data: { error: expect.stringMatching(/comment ID/) } });
			else await expect(reply).rejects.toMatchObject(why === 'signed out' ? { status: 401 } : { status: 404, body: { message: expect.stringMatching(/not found/) } });
			expect(await snapshot(TABLES)).toEqual(before);
			expect(youtube.requests).toEqual([]);
		}),
		{ numRuns: 150 }
	);
});

test('a decision reaches YouTube once, with the request already on record, and then the app stores what YouTube shows', async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.record({ verb: verbArb, id: idArb, role: roleArb, hold: holdArb, parentId: fc.constantFrom(null, 'top-1'), gone: fc.constantFrom(false, false, true), padding: fc.constantFrom('', ' ', '\t'), dryRun: fc.constantFrom('false', 'false', 'true') }),
			async ({ verb, id, role, hold, parentId, gone, padding, dryRun }) => {
				const remote = await arrange(id, { hold, parentId, dryRun });
				if (gone) remote.comments.delete(id);
				const [before, neighbour] = [await commentRow(id), await neighbourOf()];
				const { action, remote: shown, status, says } = VERBS[verb];
				const listed = [before, neighbour.row].map(({ id, text, publishedAt, parentId }) => ({ id, text, publishedAt, holdState: hold, reason: hold && 'ai score 0.60', isReply: parentId !== null }));
				expect(await queue()).toEqual(listed.toSorted((a, b) => (a.id < b.id ? -1 : 1)));
				const audit = { channelId: CLAIM_CHANNEL, commentId: id, action: dryRun === 'true' ? 'dry-run' : action, actor: 'user', authorHandle: null, reason: expect.stringMatching(/\w/) };
				remote.intercept = async () => {
					// A crash here must leave a request that the next run can finish.
					const { status: claimed, restoreIntentId } = await commentRow(id);
					expect(claimed).toBe('restoring');
					expect(await testDb().db.select().from(auditLog).all()).toEqual([expect.objectContaining({ ...audit, id: restoreIntentId })]);
				};
				const reply = await press(verb, `${padding}${id}${padding}`, { user: { ...TEST_OWNER, orgRole: role } });
				const live = dryRun === 'false';
				// Deleting a comment that is already gone is simply done.
				const missing = live && gone && verb !== 'del';
				expect(reply).toEqual({ success: expect.stringMatching(missing ? /no longer exists/ : says) });
				// A comment that is gone is completed as deleted, and the server log says so.
				expect(vi.mocked(console.warn).mock.calls).toEqual(missing ? [[expect.stringContaining(`${id} no longer exists`)]] : []);
				expect(await commentRow(id)).toEqual({ ...before, status: missing ? 'deleted' : status, decidedBy: 'human' });
				const audits = await testDb().db.select().from(auditLog).all();
				expect(audits).toEqual([expect.objectContaining(audit)]);
				expect(new Date(audits[0].createdAt!).toISOString()).toBe(audits[0].createdAt);
				expect(await neighbourOf()).toEqual(neighbour);
				if (live) {
					expect(youtube.requests.map(({ route, credential }) => [route, credential])).toEqual([['token', 'decrypted:grant'], [action === 'delete' ? 'remove' : 'moderation', 'Bearer access-token']]);
					expect(remote.writes).toHaveLength(1);
					expect(remote.comments.get(id)).toEqual(gone ? undefined : shown);
					// The hold no longer applies; one already sent is left for the next run to reverse.
					expect(await holdOf(id)).toBe(hold === 'pending' ? 'superseded' : hold === 'dispatched' ? 'cancelling' : hold);
				} else expect(youtube.requests).toEqual([]);
				// A decided comment has left the queue.
				expect((await queue()).map((row) => row.id)).toEqual(['neighbour']);
				await expect(press('approve', id)).rejects.toMatchObject({ status: 404 });
				expect(await testDb().db.select().from(auditLog).all()).toEqual(audits);
			}
		),
		{ numRuns: 200 }
	);
});

/** Before YouTube answers yes, a failure gives the comment back; afterwards, or when nobody knows, the request stays. */
const FAULTS = {
	'channel paused': { kept: false, writes: 0 },
	'refresh fails': { kept: false, writes: 0 },
	'write refused': { kept: false, writes: 1 },
	'outcome unknown': { kept: true, writes: 1, says: /paused/ },
	'save fails': { kept: true, writes: 1, says: /resolves automatically/ },
	'channel paused during the write': { kept: true, writes: 1, says: /resolves automatically/ }
} as const;

test('a failed decision returns to the queue only when YouTube certainly did not apply it, and otherwise stays claimed', async () => {
	await fc.assert(
		fc.asyncProperty(verbArb, fc.constantFrom(...(Object.keys(FAULTS) as (keyof typeof FAULTS)[])), holdArb, fc.constantFrom(403, 429), fc.constantFrom(null, 500, 503), async (verb, fault, hold, refused, broken) => {
			const remote = await arrange('c1', { hold });
			const [before, neighbour] = [await commentRow('c1'), await neighbourOf()];
			const pause = () => testDb().db.update(channels).set({ active: 0 });
			if (fault === 'channel paused') await pause();
			if (fault === 'refresh fails') youtube.handlers.token = () => refusal(500, SECRET);
			// Even a refusal that invites a retry is never sent again on its own.
			if (fault === 'write refused') remote.intercept = async () => refusal(refused, SECRET);
			if (fault === 'outcome unknown') remote.intercept = async () => { if (broken) return refusal(broken, SECRET); throw new Error(SECRET); };
			if (fault === 'channel paused during the write') remote.intercept = async () => void (await pause());
			if (fault === 'save fails') await testDb().client.execute(`CREATE TRIGGER fail_save BEFORE UPDATE ON comments WHEN NEW.status IN ('approved', 'rejected', 'deleted') BEGIN SELECT RAISE(ABORT, 'save failed'); END`);
			let reply: Awaited<ReturnType<typeof press>>;
			try {
				reply = await press(verb, 'c1');
			} finally {
				await testDb().client.execute('DROP TRIGGER IF EXISTS fail_save');
			}
			const { kept, writes, ...rest } = FAULTS[fault];
			expect(reply).toEqual({ status: 500, data: { error: expect.stringMatching('says' in rest ? rest.says : /back in the queue/) } });
			expect(JSON.stringify(reply)).not.toContain(SECRET);
			expect(vi.mocked(console.error).mock.calls).toContainEqual([expect.any(String), VERBS[verb].action, 'c1', expect.any(Error)]);
			expect(remote.writes).toHaveLength(writes);
			expect(await neighbourOf()).toEqual(neighbour);
			const audits = await testDb().db.select().from(auditLog).all();
			remote.intercept = async () => {};
			youtube.handlers.token = () => ({ access_token: 'access-token' });
			await testDb().db.update(channels).set({ active: 1 });
			if (!kept) {
				expect(await commentRow('c1')).toEqual({ ...before, decidedBy: 'none' });
				expect(audits).toEqual([]);
				// A hold set aside for this decision applies again.
				expect(await holdOf('c1')).toBe(hold === 'superseded' ? 'pending' : hold);
				expect(await press(verb, 'c1')).toMatchObject({ success: expect.any(String) });
			} else {
				expect(await commentRow('c1')).toMatchObject({ status: 'restoring', restoreIntentId: audits[0].id });
				expect(audits).toEqual([expect.objectContaining({ action: VERBS[verb].action, actor: 'user' })]);
				await runEnforcement(CLAIM_CHANNEL, 'access-token', undefined, null, 0);
				// An unknown outcome is never repeated; a decision YouTube took is finished by the next run.
				if (fault === 'outcome unknown') expect(remote.writes.filter(({ state }) => state !== 'heldForReview')).toHaveLength(1);
				expect(await commentRow('c1')).toMatchObject(fault === 'outcome unknown' ? { status: 'restoring', humanDispatchState: 'uncertain' } : { status: VERBS[verb].status, restoreIntentId: null });
			}
		}),
		{ numRuns: 120 }
	);
});

test('a claim that cannot be recorded whole is not made at all', async () => {
	await fc.assert(
		fc.asyncProperty(verbArb, async (verb) => {
			await arrange('c1');
			const before = await snapshot(TABLES);
			await testDb().client.execute(`CREATE TRIGGER fail_binding BEFORE UPDATE OF restore_intent_id ON comments WHEN NEW.restore_intent_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'binding failed'); END`);
			try {
				await expect(press(verb, 'c1')).rejects.toThrow();
			} finally {
				await testDb().client.execute('DROP TRIGGER fail_binding');
			}
			expect(await snapshot(TABLES)).toEqual(before);
			expect(youtube.requests).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});

test('a decision overtaken by a newer one neither writes over it nor releases it', async () => {
	await fc.assert(
		fc.asyncProperty(verbArb, fc.constantFrom('replaced before the write', 'reserved before the write', 'refresh fails after replacement', 'refused after replacement'), async (verb, race) => {
			const remote = await arrange('c1');
			let newer: Partial<typeof comments.$inferInsert> = {};
			const overtake = async () => {
				newer = race === 'reserved before the write' ? { humanDispatchToken: 'other', humanDispatchState: 'in_flight' } : { restoreIntentId: await seedAudit('c1', 'restore') };
				await testDb().db.update(comments).set(newer).where(eq(comments.id, 'c1'));
			};
			if (race === 'refused after replacement') remote.intercept = async () => { await overtake(); return refusal(403, SECRET); };
			else youtube.handlers.token = async () => {
				await overtake();
				return race === 'refresh fails after replacement' ? refusal(403, SECRET) : { access_token: 'access-token' };
			};
			const reply = await press(verb, 'c1');
			expect(reply).toEqual(race.endsWith('before the write') ? { status: 409, data: { error: expect.stringMatching(/in progress/) } } : { status: 500, data: { error: expect.stringMatching(/changed while/) } });
			expect(await commentRow('c1')).toMatchObject({ status: 'restoring', ...newer });
			expect(await testDb().db.select().from(auditLog).all()).toHaveLength(race === 'reserved before the write' ? 1 : 2);
			expect(remote.accepted).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});
