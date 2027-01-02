import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const provider = vi.hoisted(() => ({ resolve: vi.fn(), refresh: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: { ENCRYPTION_KEY: 'synthetic-test-key' } }));
vi.mock('$lib/server/youtube', async (original) => ({ ...(await original<typeof import('$lib/server/youtube')>()), resolveHandleChannelId: provider.resolve, refreshAccessToken: provider.refresh }));

// First: it replaces the database that the modules below open.
import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { MAX_HANDLES_PER_CHANNEL } from '$lib/server/allowlist';
import { encrypt } from '$lib/server/crypto';
import { channelAllowedHandles, channels, rules } from '$lib/server/db/schema';
import { snapshot, submit } from '$lib/server/testactions';
import { RULE_ACTIONS, RULE_TYPES, alternationArb, backreferenceArb, isoTimestampArb, ruleConfigRowArb, safeRegexArb, unsafeRegexArb } from '$lib/server/testarbitraries';
import { expectInformativeLogs } from '$lib/server/testlogs';
import { GoogleGrantExpiredError, HandleNotFoundError } from '$lib/server/youtube';
import { actions, load } from './+page.server';

const TABLES = ['rules', 'channels', 'channel_allowed_handles'];
setupTestDb(TABLES);
const SECRET = 'raw provider diagnostic';
const CIPHERTEXT = encrypt('refresh-token');

let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	error = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
	expectInformativeLogs(error);
	vi.restoreAllMocks();
});

const handleArb = fc.stringMatching(/^[a-z0-9._-]{3,30}$/);
const roleArb = fc.constantFrom('member', 'admin', 'owner');
const channelRow = (id: string, orgId = 'org-1', refreshTokenEnc = CIPHERTEXT) => ({ id, userId: 'user-1', orgId, title: `Channel ${id}`, refreshTokenEnc });
async function arrange(orgId = 'org-1', refreshTokenEnc = CIPHERTEXT) {
	await wipeTables(TABLES);
	// Clearing the spies would hide what earlier inputs logged from the check after the test.
	expectInformativeLogs(error);
	error.mockClear();
	provider.resolve.mockReset().mockResolvedValue('verified-author');
	provider.refresh.mockReset().mockResolvedValue('access-token');
	await testDb().db.insert(channels).values([channelRow('UC1', orgId, refreshTokenEnc), channelRow('UC2')]);
}
const addHandles = async (channelId: string, handles: string[]) => (handles.length ? testDb().db.insert(channelAllowedHandles).values(handles.map((handle) => ({ channelId, handle }))).returning() : []);
const read = (locals: object, id = 'UC1') => load({ params: { id }, locals } as never);
/** An id that names the row, a stranger, or nothing at all. */
const targetArb = fc.oneof(fc.constantFrom('own', 'own', 'other channel', 'unknown'), fc.constantFrom('abc', '', '0', '-3', '1.5', null).map((raw) => ({ raw })));

test('only the channel’s own team can read or change its rules and handles', async () => {
	const forms = { add: { type: 'keyword', pattern: 'spam', action: 'hold' }, remove: { ruleId: '1' }, addHandle: { handle: 'someuser' }, removeHandle: { handleId: '1' } };
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...(Object.keys(forms) as (keyof typeof forms)[])), fc.constantFrom('signed out', 'foreign', 'missing'), async (name, caller) => {
			await arrange(caller === 'foreign' ? 'org-2' : 'org-1');
			await testDb().db.insert(rules).values({ id: 1, channelId: 'UC1', type: 'keyword', pattern: 'spam', action: 'hold' });
			await testDb().db.insert(channelAllowedHandles).values({ id: 1, channelId: 'UC1', handle: 'someuser' });
			const before = await snapshot(TABLES);
			const [id, user] = [caller === 'missing' ? 'UC-missing' : 'UC1', caller === 'signed out' ? null : TEST_OWNER];
			const status = caller === 'signed out' ? 401 : 404;
			await expect(submit(actions[name], { id, user, fields: forms[name] })).rejects.toMatchObject({ status });
			await expect(read({ user }, id)).rejects.toMatchObject({ status });
			expect(await snapshot(TABLES)).toEqual(before);
			expect(provider.resolve).not.toHaveBeenCalled();
		}),
		{ numRuns: 100 }
	);
});

test('the page gets this channel’s rules and handles, newest handle first, and never the credential', async () => {
	const ruleArb = fc.record({ row: ruleConfigRowArb, channelId: fc.constantFrom('UC1', 'UC2') });
	await fc.assert(
		fc.asyncProperty(fc.array(ruleArb, { maxLength: 5 }), fc.uniqueArray(handleArb, { maxLength: 4 }), fc.uniqueArray(handleArb, { maxLength: 2 }), async (stored, mine, others) => {
			await arrange();
			for (const { row, channelId } of stored) await testDb().db.insert(rules).values({ type: row.type, pattern: row.pattern, action: row.action, channelId });
			const handles = await addHandles('UC1', mine);
			await addHandles('UC2', others);
			const own = await testDb().db.select().from(rules).where(eq(rules.channelId, 'UC1')).all();
			expect(own).toHaveLength(stored.filter(({ channelId }) => channelId === 'UC1').length);
			expect(await read({ user: TEST_OWNER })).toEqual({ ch: { id: 'UC1', title: 'Channel UC1' }, rs: own, handles: handles.toReversed() });
			// The layout explains an outage, so this load must not fail on the missing user.
			expect(await read({ user: null, dbDown: true })).toEqual({ ch: { id: 'UC1', title: '' }, rs: [], handles: [], maintenance: true });
		}),
		{ numRuns: 100 }
	);
});

test('a rule is stored without surrounding spaces exactly when it is safe to run, and otherwise the owner learns what is wrong with it', async () => {
	const verdictOf = ({ pattern, unsafe }: { pattern: string; unsafe: boolean }) => ({ pattern, flaw: unsafe ? /unsafe regex/ : null });
	const regexArb = fc.oneof(
		{ weight: 4, arbitrary: alternationArb.map(verdictOf) },
		{ weight: 2, arbitrary: backreferenceArb.map(verdictOf) },
		safeRegexArb.map((pattern) => ({ pattern, flaw: null })),
		unsafeRegexArb.map((pattern) => ({ pattern: `a${pattern}a`, flaw: /regex/ })),
		fc.integer({ min: 250, max: 262 }).map((length) => ({ pattern: 'a'.repeat(length), flaw: length > 256 ? /unsafe regex/ : null })),
		fc.stringMatching(/^[a-z]{1,9}$/).map((word) => ({ pattern: `(${word}`, flaw: /invalid regex: \S/ }))
	);
	const formArb = fc.record({
		type: fc.oneof({ weight: 12, arbitrary: fc.constantFrom('regex', 'regex', ...RULE_TYPES) }, fc.constantFrom('banana', '', null)),
		body: fc.oneof({ weight: 12, arbitrary: regexArb }, fc.constantFrom('', '   ', null).map((pattern) => ({ pattern, flaw: null }))),
		action: fc.oneof({ weight: 12, arbitrary: fc.constantFrom(...RULE_ACTIONS) }, fc.constantFrom('nuke', '', null))
	});
	const spaceArb = fc.constantFrom('', ' ', '\t ');
	await fc.assert(
		fc.asyncProperty(formArb, spaceArb, roleArb, async ({ type, body: { pattern, flaw }, action }, space, orgRole) => {
			await arrange();
			const before = await snapshot(TABLES);
			const rule = { type: type ?? '', pattern: (pattern ?? '').trim(), action: action ?? '' };
			// What is wrong is reported in this order.
			const flaws: [boolean, RegExp | null][] = [
				[!RULE_TYPES.some((known) => known === rule.type), new RegExp(`type: ${rule.type}$`)],
				[!RULE_ACTIONS.some((known) => known === rule.action), new RegExp(`action: ${rule.action}$`)],
				[rule.pattern === '', /empty pattern/],
				[rule.type === 'regex', flaw]
			];
			const reason = flaws.find(([applies]) => applies)?.[1] ?? null;
			const from = Date.now();
			const reply = await submit(actions.add, { id: 'UC1', user: { ...TEST_OWNER, orgRole }, fields: { type, pattern: pattern === null ? null : `${space}${pattern}${space}`, action } });
			if (reason !== null) {
				expect(reply).toEqual({ status: 400, data: { error: expect.stringMatching(reason) } });
				expect(await snapshot(TABLES)).toEqual(before);
			} else {
				expect(reply).toEqual({ ok: true });
				const stored = await testDb().db.select().from(rules).all();
				expect(stored).toEqual([{ id: expect.any(Number), channelId: 'UC1', ...rule, createdAt: expect.any(String) }]);
				expect(new Date(stored[0].createdAt!).toISOString()).toBe(stored[0].createdAt);
				expect(Date.parse(stored[0].createdAt!)).toBeGreaterThanOrEqual(from);
				expect(Date.parse(stored[0].createdAt!)).toBeLessThanOrEqual(Date.now());
			}
		}),
		{ numRuns: 500 }
	);
});

test('removing takes away exactly the named rule or handle of this channel', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('remove', 'removeHandle'), targetArb, fc.integer({ min: 1, max: 4 }), async (name, target, count) => {
			await arrange();
			const handles = Array.from({ length: count }, (_, index) => `user${index}`);
			const values = (channelId: string) => handles.map((pattern) => ({ channelId, type: 'user', pattern, action: 'ban' }));
			const add = async (channelId: string) => (name === 'remove' ? testDb().db.insert(rules).values(values(channelId)).returning() : addHandles(channelId, handles));
			const [own] = await add('UC1');
			const [other] = await add('UC2');
			const before = await snapshot(TABLES);
			const named = { own: own.id, 'other channel': other.id, unknown: 9_999 };
			const id = typeof target === 'string' ? String(named[target as keyof typeof named]) : target.raw;
			const reply = await submit(actions[name], { id: 'UC1', fields: { [name === 'remove' ? 'ruleId' : 'handleId']: id } });
			if (target === 'own') expect(reply).toEqual({ ok: true });
			else expect(reply).toEqual({ status: typeof target === 'string' ? 404 : 400, data: { error: expect.stringMatching(typeof target === 'string' ? /not found/ : /Invalid/) } });
			const table = name === 'remove' ? 'rules' : 'channel_allowed_handles';
			expect(await snapshot(TABLES)).toEqual({ ...before, [table]: before[table].filter((row) => target !== 'own' || row.id !== own.id) });
		})
	);
});

test('a handle is protected only after YouTube confirms it for the channel’s current connection, and a refusal says what to do', async () => {
	const REFUSALS: Record<string, { status: number; error: RegExp; hidden?: boolean }> = {
		malformed: { status: 400, error: /handle may only contain/ },
		full: { status: 400, error: new RegExp(`maximum of ${MAX_HANDLES_PER_CHANNEL}`) },
		'no such handle': { status: 400, error: /No YouTube channel/ },
		'grant expired': { status: 401, error: /reconnect/, hidden: true },
		'refresh fails': { status: 503, error: /not changed/, hidden: true },
		'lookup fails': { status: 503, error: /not changed/, hidden: true },
		'token unreadable': { status: 503, error: /not changed/, hidden: true },
		'database fails': { status: 503, error: /not changed/, hidden: true },
		disconnected: { status: 409, error: /connection changed/ },
		reconnected: { status: 409, error: /connection changed/ },
		transferred: { status: 409, error: /connection changed/ }
	};
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom('verified', 'verified', 'verified', ...Object.keys(REFUSALS)), handleArb, fc.constantFrom('', '@', ' @'), fc.boolean(), isoTimestampArb,
			async (outcome, handle, prefix, alreadyThere, createdAt) => {
				await arrange('org-1', outcome === 'token unreadable' ? 'not-ciphertext' : CIPHERTEXT);
				if (outcome === 'full') await addHandles('UC1', Array.from({ length: MAX_HANDLES_PER_CHANNEL }, (_, index) => `${index}`.padStart(31, 'x')));
				else if (alreadyThere) await testDb().db.insert(channelAllowedHandles).values({ channelId: 'UC1', handle, createdAt });
				const before = await snapshot(TABLES);
				if (outcome === 'grant expired') provider.refresh.mockRejectedValue(new GoogleGrantExpiredError(SECRET));
				if (outcome === 'refresh fails') provider.refresh.mockRejectedValue(new Error(SECRET));
				if (outcome === 'lookup fails') provider.resolve.mockRejectedValue(new Error(SECRET));
				if (outcome === 'no such handle') provider.resolve.mockRejectedValue(new HandleNotFoundError());
				const { db } = testDb();
				const change = async () => {
					if (outcome === 'transferred') await db.update(channels).set({ orgId: 'org-2' }).where(eq(channels.id, 'UC1'));
					if (outcome === 'reconnected') await db.update(channels).set({ refreshTokenEnc: encrypt('newer-token') }).where(eq(channels.id, 'UC1'));
					if (outcome === 'disconnected') await db.delete(channels).where(eq(channels.id, 'UC1'));
					const author = 'verified-author';
					return author;
				};
				if (outcome in REFUSALS && REFUSALS[outcome].status === 409) provider.resolve.mockImplementation(change);
				const broken = outcome === 'database fails' ? vi.spyOn(db, 'transaction').mockRejectedValue(new Error(SECRET)) : null;
				const reply = await submit(actions.addHandle, { id: 'UC1', fields: { handle: outcome === 'malformed' ? `${handle} x!`.slice(-20) : `${prefix}${handle.toUpperCase()} ` } });
				broken?.mockRestore();
				const { channel_allowed_handles: after } = await snapshot(TABLES);
				if (outcome === 'verified') {
					expect(reply).toEqual({ ok: true });
					expect(provider.refresh.mock.calls).toEqual([['refresh-token']]);
					expect(provider.resolve.mock.calls).toEqual([[handle, 'access-token']]);
					// The verified channel identity is not kept.
					expect(after).toEqual(alreadyThere ? before.channel_allowed_handles : [{ id: expect.any(Number), channel_id: 'UC1', handle, resolved_channel_id: null, created_at: expect.any(String) }]);
				} else {
					const { status, error: message, hidden } = REFUSALS[outcome];
					expect(reply).toEqual({ status, data: { error: expect.stringMatching(message) } });
					expect(after).toEqual(before.channel_allowed_handles);
					expect(JSON.stringify(reply)).not.toContain(SECRET);
					expect(error.mock.calls).toEqual(hidden ? [[expect.any(String), 'UC1', outcome === 'token unreadable' ? expect.any(Error) : expect.objectContaining({ message: SECRET })]] : []);
				}
			}
		),
		{ numRuns: 150 }
	);
});

test('a handle that cannot be removed stays protected and the cause stays on the server', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(handleArb, { minLength: 1, maxLength: 5 }), fc.nat(), fc.stringMatching(/^diagnostic [a-z]{6,12}$/), async (handles, pick, cause) => {
			await arrange();
			const added = await addHandles('UC1', handles);
			const before = await snapshot(TABLES);
			const broken = vi.spyOn(testDb().db, 'delete').mockImplementation(() => {
				throw new Error(cause);
			});
			const reply = await submit(actions.removeHandle, { id: 'UC1', fields: { handleId: String(added[pick % added.length].id) } });
			broken.mockRestore();
			expect(reply).toEqual({ status: 503, data: { error: expect.stringMatching(/not changed/) } });
			expect(JSON.stringify(reply)).not.toContain(cause);
			expect(error.mock.calls).toEqual([[expect.any(String), 'UC1', expect.objectContaining({ message: cause })]]);
			expect(await snapshot(TABLES)).toEqual(before);
		})
	);
});
