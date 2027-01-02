import fc from 'fast-check';
import { expect, test, vi } from 'vitest';

import { consents, invites, memberships, organizations, users } from './db/schema';
import { idArb, isoTimestampArb, MEMBERSHIP_ROLES } from './testarbitraries';
import { seedConsent, seedUser, setupTestDb, testDb, wipeTables } from './testdb';

// Harness self-test (PR #48 review): schema.ts exports the tenant tables from
// Phase A, so createTestDb's hand-written DDL must create them too — every
// Phase B+ fixture seeds orgs/memberships through this helper. Guards the
// table presence AND the constraints the app relies on (personal_for UNIQUE,
// memberships composite PK).
const TABLES = ['consents', 'invites', 'memberships', 'organizations', 'users'];
setupTestDb(TABLES);

test('wipeTables empties the given tables on demand (per-property-run freshness)', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(idArb, { minLength: 1, maxLength: 4 }), async (ids) => {
			await wipeTables(['users']);
			for (const id of ids) await seedUser(id);
			expect(await testDb().db.select().from(users).all()).toHaveLength(ids.length);
			await wipeTables(['users']);
			expect(await testDb().db.select().from(users).all()).toHaveLength(0);
		})
	);
});

// PR #121 review (amazon-q, qodo): caller-provided names are interpolated into
// SQL, so anything that is not an app-schema table must be rejected loudly —
// including names that exist in SQLite but are not ours (a silent
// `DELETE FROM sqlite_sequence` resets every AUTOINCREMENT counter).
test('wipeTables rejects tables outside the app schema loudly', async () => {
	const outsideArb = fc.oneof(fc.constantFrom('sqlite_sequence', 'sqlite_master', 'usrers'), fc.stringMatching(/^[a-z_]{1,12}$/).map((name) => `x_${name}`));
	await fc.assert(
		fc.asyncProperty(outsideArb, async (table) => {
			await expect(wipeTables([table])).rejects.toThrow(/unknown table/);
		})
	);
});

// PR #121 review (qodo): caller-ordered deletes break the moment a non-cascade
// FK lands in the schema. The wipe must suspend FK enforcement itself, and the
// OFF must precede every DELETE. The ON travels in a SEPARATE execute after
// the multiple: executeMultiple stops at the first failing statement, so an ON
// inside the same batch would be skipped by a failed DELETE (PR #122 review,
// coderabbit) — and libsql's batch() runs transactionally, where the pragma is
// a no-op, so executeMultiple remains the only harness that honors the OFF.
test('wipeTables suspends FK enforcement around the deletes', async () => {
	await fc.assert(
		fc.asyncProperty(fc.shuffledSubarray(['consents', 'invites', 'memberships', 'organizations', 'users'], { minLength: 1 }), async (tables) => {
			const multiSpy = vi.spyOn(testDb().client, 'executeMultiple');
			const execSpy = vi.spyOn(testDb().client, 'execute');
			try {
				await wipeTables(tables);
				expect(multiSpy).toHaveBeenCalledTimes(1);
				const sql = multiSpy.mock.calls[0][0] as string;
				const off = sql.indexOf('PRAGMA foreign_keys = OFF');
				expect(off).toBeGreaterThanOrEqual(0);
				for (const table of tables) expect(off).toBeLessThan(sql.indexOf(`DELETE FROM ${table}`));
				expect(sql).not.toContain('PRAGMA foreign_keys = ON');
				expect(execSpy).toHaveBeenCalledWith('PRAGMA foreign_keys = ON');
				// The ON must be issued after the multiple, never before.
				expect(execSpy.mock.invocationCallOrder[0]).toBeGreaterThan(multiSpy.mock.invocationCallOrder[0]);
			} finally {
				multiSpy.mockRestore();
				execSpy.mockRestore();
			}
		})
	);
});

// PR #122 review (coderabbit): a failed DELETE must not leave the shared
// in-memory connection with FK enforcement OFF — later tests would silently
// lose the FK violations the harness exists to catch.
test('wipeTables restores FK enforcement even when a delete fails', async () => {
	const client = testDb().client;
	await fc.assert(
		fc.asyncProperty(fc.string({ minLength: 1 }), async (message) => {
			// Simulate executeMultiple stopping mid-batch: the OFF has already taken
			// effect when the DELETE fails — exactly how the real failure mode leaves
			// the connection (a blanket rejection would never turn FK off at all).
			const spy = vi.spyOn(client, 'executeMultiple').mockImplementation(async () => {
				await client.execute('PRAGMA foreign_keys = OFF');
				throw new Error(message);
			});
			try {
				await expect(wipeTables(['users'])).rejects.toThrow(message);
			} finally {
				spy.mockRestore();
			}
			const { rows } = await client.execute('PRAGMA foreign_keys');
			expect(Number(rows[0][0])).toBe(1);
		})
	);
});

test('createTestDb creates the tenant tables', async () => {
	await fc.assert(
		fc.asyncProperty(fc.shuffledSubarray(['organizations', 'memberships', 'invites'], { minLength: 1 }), async (names) => {
			const tables = await testDb().client.execute(
				`SELECT name FROM sqlite_master WHERE name IN (${names.map((name) => `'${name}'`).join(',')}) ORDER BY name`
			);
			expect(tables.rows.map((row) => row.name)).toEqual([...names].sort());
		})
	);
});

test('tenant round-trip: org + owner membership + invite persist and read back', async () => {
	await fc.assert(
		fc.asyncProperty(idArb, idArb, idArb, fc.string({ minLength: 1 }), fc.constantFrom(...MEMBERSHIP_ROLES), isoTimestampArb, async (userId, orgId, token, name, role, expiresAt) => {
			await wipeTables(TABLES);
			await seedUser(userId);
			await testDb().db.insert(organizations).values({ id: orgId, name, personalFor: userId });
			await testDb().db.insert(memberships).values({ userId, orgId, role });
			await testDb().db.insert(invites).values({ token, orgId, role, createdBy: userId, expiresAt });
			const org = await testDb().db.select().from(organizations).all();
			const mem = await testDb().db.select().from(memberships).all();
			const inv = await testDb().db.select().from(invites).all();
			expect(org).toMatchObject([{ id: orgId, name, plan: 'free', personalFor: userId }]);
			expect(mem).toMatchObject([{ userId, orgId, role }]);
			expect(inv).toMatchObject([{ token, orgId, role, createdBy: userId, expiresAt }]);
		})
	);
});

test('personal_for UNIQUE and memberships composite PK are enforced', async () => {
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(idArb, { minLength: 5, maxLength: 5 }), async ([first, second, one, two, three]) => {
			await wipeTables(TABLES);
			await seedUser(first);
			await seedUser(second);
			await testDb().db.insert(organizations).values({ id: one, name: 'One', personalFor: first });
			await testDb().db.insert(organizations).values({ id: two, name: 'Two', personalFor: second });
			await testDb().db.insert(memberships).values({ userId: first, orgId: one, role: 'owner' });
			// Positive controls: cross memberships must SUCCEED — a PRIMARY KEY on
			// user_id alone would reject these, so they prove the key is composite.
			await testDb().db.insert(memberships).values({ userId: first, orgId: two, role: 'member' });
			await testDb().db.insert(memberships).values({ userId: second, orgId: one, role: 'member' });
			await expect(
				testDb().db.insert(organizations).values({ id: three, name: 'Dup', personalFor: first })
			).rejects.toThrow();
			await expect(
				testDb().db.insert(memberships).values({ userId: first, orgId: one, role: 'member' })
			).rejects.toThrow();
		})
	);
});

// seedConsent must seed the evidentiary defaults a consent row carries — the
// exact checkbox text, IP, and user agent are the audit evidence, and the
// doc version default tracks LEGAL_VERSION-era fixtures.
test('seedConsent seeds the evidentiary defaults', async () => {
	await fc.assert(
		fc.asyncProperty(idArb, async (userId) => {
			await wipeTables(TABLES);
			await seedUser(userId);
			await seedConsent(userId);
			const rows = await testDb().db.select().from(consents).all();
			expect(rows).toMatchObject([
				{
					userId,
					email: `${userId}@example.com`,
					docVersion: 'v1.2',
					checkboxText: 'I agree',
					ip: '127.0.0.1',
					userAgent: 'test',
					marketingOptIn: 0
				}
			]);
			expect(rows[0].createdAt).toEqual(expect.any(String));
		})
	);
});

test('seedConsent honors an explicit createdAt and docVersion override', async () => {
	await fc.assert(
		fc.asyncProperty(idArb, isoTimestampArb, fc.string({ minLength: 1 }), async (userId, createdAt, docVersion) => {
			await wipeTables(TABLES);
			await seedUser(userId);
			await seedConsent(userId, createdAt, docVersion);
			const rows = await testDb().db.select().from(consents).all();
			expect(rows).toMatchObject([{ createdAt, docVersion }]);
		})
	);
});
