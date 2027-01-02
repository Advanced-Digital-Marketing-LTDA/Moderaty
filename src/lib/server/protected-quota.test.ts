import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';
import '$lib/server/testarbitraries';

vi.mock('$env/dynamic/private', () => ({ env: { DRY_RUN: 'false', GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' } }));
vi.mock('$lib/server/crypto', () => ({ decrypt: () => 'refresh-token' }));

import { setupTestDb, testDb, wipeTables } from './testdb';
import { auditLog, channelAllowedHandles, channels, moderationActions, rules } from './db/schema';
import { DeadlineExceededError } from './http';
import { createFakeYoutube, listPage, modelRemote, refusal } from './pipeline/fake-youtube';
import { runChannel } from './pipeline/run';

const TABLES = ['channels', 'channel_allowed_handles', 'rules', 'comments', 'moderation_actions', 'audit_log', 'youtube_quota_usage'];
setupTestDb(TABLES);

const youtube = createFakeYoutube();
beforeEach(() => {
	youtube.reset();
	vi.stubGlobal('fetch', youtube.fetch);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const AT = '2026-01-01T00:00:00.000Z';
const WARNING = 'YouTube author handles could not be loaded';
const idOf = (index: number) => `c${index}`;
const handleLookups = () => youtube.requests.filter((request) => request.params.has('forHandle')).map((request) => request.params.get('forHandle')!);

/** A page of comments, one per author, every one matching the channel's ban rule. */
async function arrange(authors: number, protectedAuthors: number[], extraHandles: number) {
	await wipeTables(TABLES);
	youtube.reset();
	const db = testDb().db;
	await db.insert(channels).values({ id: 'owner', title: 'Channel', refreshTokenEnc: 'grant' });
	await db.insert(rules).values({ channelId: 'owner', type: 'keyword', pattern: 'ban-trigger', action: 'ban' });
	const handles = [...protectedAuthors.map((index) => `handle_${index}`), ...Array.from({ length: extraHandles }, (_, index) => `elsewhere_${index}`)];
	for (const handle of handles) await db.insert(channelAllowedHandles).values({ channelId: 'owner', handle });
	const remote = modelRemote(youtube, Array.from({ length: authors }, (_, index) => [idOf(index), 'published']));
	const items = Array.from({ length: authors }, (_, index) => ({
		id: `thread-${index}`,
		snippet: { topLevelComment: { id: idOf(index), snippet: { textDisplay: 'ban-trigger', publishedAt: AT, authorChannelId: { value: `author-${index}` }, authorDisplayName: 'Name' } } }
	}));
	youtube.handlers.threads = () => listPage(items);
	youtube.handlers.listing = (params) => {
		if (params.has('forHandle')) return { items: [{ id: 'someone-elsewhere' }] };
		return { items: params.get('id')!.split(',').map((id) => ({ id, snippet: { customUrl: `@handle_${id.slice('author-'.length)}` } })) };
	};
	youtube.handlers.identities = (params) => ({ items: params.get('id')!.split(',').map((id) => ({ id, snippet: { authorChannelId: { value: `author-${id.slice(1)}` } } })) });
	return remote;
}
const audits = () => testDb().db.select().from(auditLog).all();
const actions = () => testDb().db.select().from(moderationActions).all();

test('while the page names its authors no handle is looked up, and protected ones are spared', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 0, max: 6 }), fc.array(fc.nat(5), { maxLength: 3 }), fc.integer({ min: 0, max: 97 }), async (authors, picks, extra) => {
			const spared = [...new Set(picks.filter((pick) => pick < authors))];
			const remote = await arrange(authors, spared, extra);
			for (let run = 0; run < 2; run++) await runChannel('owner', { forceDryRun: false });
			expect(handleLookups()).toEqual([]);
			const banned = Array.from({ length: authors }, (_, index) => index).filter((index) => !spared.includes(index)).map(idOf);
			expect(remote.writes.flatMap((write) => write.ids).sort()).toEqual(banned);
			expect(remote.writes.every((write) => write.ban)).toBe(true);
			expect((await actions()).map((action) => action.commentId).sort()).toEqual(banned);
		}),
		{ numRuns: 100 }
	);
});

const failureArb = fc.constantFrom('forbidden', 'serverError', 'transport');
function failHandles(failure: string) {
	const listing = youtube.handlers.listing;
	youtube.handlers.listing = (params) => {
		if (params.has('forHandle')) return listing(params);
		if (failure === 'transport') throw new TypeError('connection lost');
		return refusal(failure === 'forbidden' ? 403 : 500, 'backendError');
	};
}
async function settle<T>(work: Promise<T>): Promise<T> {
	let done = false;
	const finished = work.finally(() => { done = true; });
	while (!done) await vi.advanceTimersByTimeAsync(1_000);
	return finished;
}

test('a failed handle lookup never stops moderation, and every record of it says handles are missing', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 4 }), failureArb, fc.boolean(), fc.boolean(), async (authors, failure, configured, preview) => {
			vi.useFakeTimers({ toFake: ['setTimeout'] });
			const remote = await arrange(authors, [], configured ? 2 : 0);
			failHandles(failure);
			const options = preview ? { forceDryRun: true, window: { boundary: '2025-01-01T00:00:00Z', pageToken: null } } : { forceDryRun: false };
			const result = await settle(runChannel('owner', options));
			vi.useRealTimers();
			expect(result).toMatchObject({ fetched: authors, acted: authors, partial: false, handleLookupError: true, dryRun: preview });
			expect(remote.writes.flatMap((write) => write.ids)).toHaveLength(preview ? 0 : authors);
			const written = await audits();
			expect(written).toHaveLength(authors);
			for (const row of written) {
				expect(row.authorHandle).toBeNull();
				expect(row.action).toBe(preview ? 'dry-run' : 'ban');
				if (preview) expect(row.reason).toContain(WARNING);
			}
		}),
		{ numRuns: 100 }
	);
});

test('a deadline during the handle lookup stops the run before any write', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.boolean(), async (authors, configured) => {
			const remote = await arrange(authors, [], configured ? 2 : 0);
			youtube.handlers.listing = () => {
				throw new DeadlineExceededError();
			};
			await expect(runChannel('owner', { forceDryRun: false })).resolves.toMatchObject({ partial: true, stoppedReason: 'deadline' });
			expect(remote.writes).toEqual([]);
			expect(await actions()).toEqual([]);
		}),
		{ numRuns: 100 }
	);
});
