import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

import { setupTestDb, testDb, TEST_OWNER, seedUser, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
import { makeCookies } from '$lib/server/testcookies';
import { createSession, SESSION_COOKIE } from '$lib/server/session';

import { actions, load } from './+page.server';

const TABLES = ['sessions', 'users'];
setupTestDb(TABLES);

const thrownBy = (run: () => unknown) => Promise.resolve().then(run).then(() => null, (thrown: unknown) => thrown);
const sessionTokens = async () => (await testDb().client.execute('SELECT id FROM sessions')).rows.map(({ id }) => String(id)).sort();

/** Runs with a session store that refuses to delete anything, when broken. */
async function withSessionStore<T>(broken: boolean, run: () => Promise<T>): Promise<T> {
	if (broken) await testDb().client.execute(`CREATE TRIGGER refuse_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'session store is down'); END`);
	try {
		return await run();
	} finally {
		await testDb().client.execute('DROP TRIGGER IF EXISTS refuse_delete');
	}
}

const SIGNED_OUT = { status: 302, location: '/login' };

test('signing out ends that session and no other, and the browser forgets it, even while the database is down', async () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.integer({ min: 0, max: 3 }), async (signedIn, dbDown, broken, hasCookie, others) => {
			await wipeTables(TABLES);
			await seedUser(TEST_OWNER.id);
			const { token } = await createSession(TEST_OWNER.id);
			const kept = await Promise.all(Array.from({ length: others }, () => createSession(TEST_OWNER.id)));
			const cookies = makeCookies();
			if (hasCookie) cookies.set(SESSION_COOKIE, token, { path: '/' });
			log.mockClear();

			// While the database is down nobody can be recognized, so there is no user.
			const user = signedIn && !dbDown ? TEST_OWNER : null;
			const thrown = await withSessionStore(broken, () => thrownBy(() => actions.default({ cookies, locals: { user, dbDown } } as never)));

			const allowed = dbDown || user !== null;
			const failed = allowed && hasCookie && broken;
			const left = allowed && (!failed || dbDown);
			if (left) expect(thrown).toMatchObject(SIGNED_OUT);
			else if (failed) expect(thrown).toBeInstanceOf(Error);
			else expect(thrown).toMatchObject({ status: 401 });

			expect(cookies.deleteCalls).toEqual(left ? [{ name: SESSION_COOKIE, opts: { path: '/' } }] : []);
			const ended = allowed && hasCookie && !broken;
			expect(await sessionTokens()).toEqual([...kept.map((session) => session.token), ...(ended ? [] : [token])].sort());
			// A session that outlives its sign-out is reported, with the cause.
			expect(log.mock.calls.length).toBe(failed && dbDown ? 1 : 0);
			if (failed && dbDown) expect(log.mock.calls[0]).toEqual([expect.stringMatching(/logout.*session/), expect.any(Error)]);
		})
	);
	log.mockRestore();
});

test('opening the address signs nobody out and leads to the sign-in page', async () => {
	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.boolean(), fc.integer({ min: 0, max: 3 }), async (signedIn, hasCookie, others) => {
			await wipeTables(TABLES);
			await seedUser(TEST_OWNER.id);
			const sessions = await Promise.all(Array.from({ length: others + 1 }, () => createSession(TEST_OWNER.id)));
			const cookies = makeCookies();
			if (hasCookie) cookies.set(SESSION_COOKIE, sessions[0].token, { path: '/' });
			const locals = { user: signedIn ? TEST_OWNER : null };

			expect(await thrownBy(() => load({ cookies, locals } as never))).toMatchObject({ status: 308, location: '/login' });
			// It needs nothing from the request to do so.
			expect(await thrownBy(() => load({} as Parameters<typeof load>[0]))).toMatchObject({ status: 308, location: '/login' });

			expect(cookies.deleteCalls).toEqual([]);
			expect(await sessionTokens()).toEqual(sessions.map((session) => session.token).sort());
		})
	);
});
