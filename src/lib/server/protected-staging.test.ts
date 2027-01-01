import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

vi.mock('$env/dynamic/private', () => ({ env: { DRY_RUN: 'false' } }));

import { setupTestDb, testDb, wipeTables } from './testdb';
import { auditLog, channelAllowedHandles, channels, comments, moderationActions } from './db/schema';
import { loadProtectedIdentities } from './allowlist';
import { decide } from './pipeline/decisions';
import { stageDecisions } from './pipeline/staging';
import { runEnforcement } from './pipeline/enforcement';
import { createFakeYoutube, modelRemote, refusal, type RemoteState } from './pipeline/fake-youtube';
import { prepareRules } from './rules';

const TABLES = ['channels', 'channel_allowed_handles', 'comments', 'moderation_actions', 'audit_log'];
setupTestDb(TABLES);

const youtube = createFakeYoutube();
beforeEach(() => {
	youtube.reset();
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const VERBS = ['hold', 'reject', 'ban', 'delete'] as const;
type Verb = (typeof VERBS)[number];
const OUTCOME: Record<Verb, RemoteState> = { hold: 'heldForReview', reject: 'rejected', ban: 'rejected', delete: 'deleted' };
const HELD: Record<Verb, string> = { hold: 'held', reject: 'rejected', ban: 'rejected', delete: 'deleted' };
const rules = prepareRules(VERBS.map((action, id) => ({ id: id + 1, type: 'keyword', pattern: `${action}-trigger`, action })));
const idOf = (index: number) => `c${index}`;
const authorOf = (id: string) => `author-${id}`;

/** How protection stands for one comment's author. */
type Protection = 'none' | 'verified' | 'missing';
const entryArb = fc.record({ verb: fc.constantFrom<Verb>(...VERBS), protection: fc.constantFrom<Protection>('none', 'none', 'verified', 'missing') });
type Entry = { verb: Verb; protection: Protection };

async function arrange(entries: Entry[]) {
	await wipeTables(TABLES);
	youtube.reset();
	await testDb().db.insert(channels).values({ id: 'owner', title: 'Channel', refreshTokenEnc: 'grant' });
	const remote = modelRemote(youtube, entries.map((_, index) => [idOf(index), 'published']));
	youtube.handlers.identities = (params) => ({ items: params.get('id')!.split(',').map((id) => ({ id, snippet: { authorChannelId: { value: authorOf(id) } } })) });
	// A handle answers with its author while verified, and names nobody otherwise.
	youtube.handlers.listing = (params) => {
		const handle = params.get('forHandle')?.replace('@', '');
		if (!handle) return { items: [] };
		return { items: handle.startsWith('person-') ? [{ id: authorOf(handle.slice('person-'.length)) }] : [] };
	};
	return remote;
}
async function protect(entries: Entry[]) {
	for (const [index, entry] of entries.entries()) {
		if (entry.protection === 'none') continue;
		const handle = entry.protection === 'verified' ? `person-${idOf(index)}` : `gone-${idOf(index)}`;
		await testDb().db.insert(channelAllowedHandles).values({ channelId: 'owner', handle });
	}
}
const comment = (index: number, verb: Verb) => ({ id: idOf(index), threadId: idOf(index), videoId: null, authorChannelId: authorOf(idOf(index)), authorName: 'Display Name', text: `${verb}-trigger`, publishedAt: '2026-01-01T00:00:00Z' });
const scored = async (entries: Entry[], resolve?: (handle: string) => Promise<string>) => {
	const snapshot = await loadProtectedIdentities('owner', undefined, resolve);
	return Promise.all(entries.map((entry, index) => decide(comment(index, entry.verb), rules, snapshot, null, { remaining: 0 }, { protections: { protectLgbtqia: 0, protectWomen: 0 }, deadline: undefined, openAiKey: undefined })));
};
const stage = (decisions: Awaited<ReturnType<typeof scored>>) => stageDecisions('owner', decisions, { accessToken: 'token' });
const enforce = () => runEnforcement('owner', 'token', undefined, null, 0);
const stored = async () => ({
	actions: new Map((await testDb().db.select().from(moderationActions).all()).map((row) => [row.commentId, row])),
	comments: new Map((await testDb().db.select().from(comments).all()).map((row) => [row.id, row])),
	audits: await testDb().db.select().from(auditLog).all()
});
const entriesArb = fc.array(entryArb, { minLength: 1, maxLength: 5 });

test('protection added after scoring replaces the stale verdict before anything is staged', async () => {
	await fc.assert(
		fc.asyncProperty(entriesArb, async (entries) => {
			await arrange(entries);
			const decisions = await scored(entries);
			await protect(entries);
			await stage(decisions);
			const after = await stored();
			for (const [index, entry] of entries.entries()) {
				const id = idOf(index);
				expect(after.comments.get(id)).toMatchObject({ authorName: null, authorChannelId: null });
				if (entry.protection === 'verified') {
					expect(after.comments.get(id)).toMatchObject({ status: 'approved', decidedBy: 'allowlist' });
					expect(after.actions.get(id)).toBeUndefined();
					expect(after.audits.filter((row) => row.commentId === id)).toEqual([expect.objectContaining({ action: 'approve', reason: 'protected handle', authorHandle: `person-${id}` })]);
				} else {
					expect(after.comments.get(id)).toMatchObject({ status: HELD[entry.verb], decidedBy: 'rule' });
					expect(after.actions.get(id)).toMatchObject({ action: entry.verb, state: 'pending' });
				}
			}
		}),
		{ numRuns: 100 }
	);
});

/** The same entries, with the first changed when none already has what the test needs. */
const including = <T>(entries: T[], has: (entry: T) => boolean, make: (entry: T) => T) =>
	entries.some(has) ? entries : [make(entries[0]), ...entries.slice(1)];

test('a protection that cannot be resolved, or is removed, after scoring leaves the comment to a person', async () => {
	await fc.assert(
		fc.asyncProperty(entriesArb, fc.boolean(), async (drawn, removed) => {
			const entries = including(drawn, (entry) => entry.protection === 'verified', (entry) => ({ ...entry, protection: 'verified' as const }));
			await arrange(entries);
			if (removed) await protect(entries);
			const resolve = async (handle: string) => authorOf(handle.slice('person-'.length));
			const decisions = await scored(entries, removed ? resolve : undefined);
			if (removed) await testDb().db.delete(channelAllowedHandles);
			else {
				await protect(entries);
				youtube.handlers.listing = () => refusal(503, 'backendError');
			}
			vi.useFakeTimers({ toFake: ['setTimeout'] });
			let done = false;
			const staging = stage(decisions).then(() => { done = true; });
			while (!done) await vi.advanceTimersByTimeAsync(1_000);
			await staging;
			vi.useRealTimers();
			const after = await stored();
			for (const [index, entry] of entries.entries()) {
				const id = idOf(index);
				if (removed && entry.protection !== 'verified') continue;
				expect(after.comments.get(id)).toMatchObject({ status: 'pending', decidedBy: 'none' });
				expect(after.actions.get(id)).toMatchObject({ action: 'hold' });
				expect(after.audits.filter((row) => row.commentId === id)).toEqual([expect.objectContaining({ action: 'queue', authorHandle: null })]);
			}
		}),
		{ numRuns: 100 }
	);
});

test('protection added after staging stops every removal of that author, and undoes one already sent', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.record({ verb: fc.constantFrom<Verb>(...VERBS), protection: fc.constantFrom<Protection>('none', 'verified'), sent: fc.boolean() }), { minLength: 1, maxLength: 5 }), async (drawn) => {
			const entries = including(drawn, (entry) => entry.protection === 'verified', (entry) => ({ ...entry, protection: 'verified' as const }));
			const remote = await arrange(entries);
			await stage(await scored(entries));
			for (const [index, entry] of entries.entries()) {
				// A dispatched write may already be live; a deletion cannot be undone, so none is sent here.
				if (!entry.sent || entry.verb === 'delete') continue;
				await testDb().db.update(moderationActions).set({ state: 'dispatched' }).where(eq(moderationActions.commentId, idOf(index)));
				remote.comments.set(idOf(index), { state: OUTCOME[entry.verb], banned: false });
			}
			await protect(entries);
			await enforce();
			const first = await stored();
			for (const [index, entry] of entries.entries()) {
				// A removal that never left is dropped at once; one that may be live waits for its undo.
				if (entry.protection === 'verified' && entry.verb !== 'hold') expect(first.actions.get(idOf(index))!.state).toBe(entry.sent && entry.verb !== 'delete' ? 'cancelling' : 'superseded');
			}
			await enforce();
			const after = await stored();
			for (const [index, entry] of entries.entries()) {
				const id = idOf(index);
				const writes = remote.writes.filter((write) => write.ids.includes(id));
				if (entry.protection === 'none' || entry.verb === 'hold') {
					expect(after.actions.get(id)).toMatchObject({ action: entry.verb, state: 'completed' });
					expect(remote.comments.get(id)!.state).toBe(OUTCOME[entry.verb]);
					continue;
				}
				expect(after.actions.get(id)!.state).toBe('superseded');
				expect(after.comments.get(id)).toMatchObject({ status: 'approved', decidedBy: 'allowlist' });
				expect(remote.comments.get(id)!.state).toBe('published');
				expect(writes.map((write) => write.state)).toEqual(entry.sent && entry.verb !== 'delete' ? ['published'] : []);
			}
		}),
		{ numRuns: 100 }
	);
});

test('when authors cannot be looked up, holds still go out and every removal waits', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(entryArb.map((entry) => ({ ...entry, protection: 'none' as const })), { minLength: 1, maxLength: 6 }), fc.constantFrom<Verb>(...VERBS.filter((verb) => verb !== 'hold')), async (drawn, removal) => {
			const entries = including(drawn, (entry) => entry.verb !== 'hold', (entry) => ({ ...entry, verb: removal }));
			const remote = await arrange(entries);
			await stage(await scored(entries));
			await protect([{ verb: 'hold', protection: 'verified' }]);
			youtube.handlers.identities = () => refusal(403, 'quotaExceeded');
			await expect(enforce()).rejects.toThrow('403');
			const after = await stored();
			for (const [index, entry] of entries.entries()) {
				expect(after.actions.get(idOf(index))).toMatchObject({ action: entry.verb, state: entry.verb === 'hold' ? 'completed' : 'pending' });
				expect(remote.comments.get(idOf(index))!.state).toBe(entry.verb === 'hold' ? 'heldForReview' : 'published');
			}
		}),
		{ numRuns: 100 }
	);
});
