import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	env: { UNLIMITED_ACCESS_EMAILS: undefined as string | undefined, MODERATY_DEPLOYMENT: 'official-hosted' as string | undefined }
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import { memberships, organizations, users } from '$lib/server/db/schema';
import { setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import '$lib/server/testarbitraries';
import { isComplimentaryEmail, orgHasUnlimitedAccess, unlimitedAccessEmails } from './unlimitedAccess';

setupTestDb(['memberships', 'organizations', 'users']);

beforeEach(() => {
	mocks.env.MODERATY_DEPLOYMENT = 'official-hosted';
	mocks.env.UNLIMITED_ACCESS_EMAILS = undefined;
});

const email = fc.stringMatching(/^[a-z]{1,6}@[a-z]{1,6}\.test$/);
const padding = fc.constantFrom('', ' ', '  ', '\t');
/** One address as an operator might type it: any casing, padded. */
const typed = (address: fc.Arbitrary<string>) =>
	fc.tuple(address, fc.boolean(), padding, padding).map(([value, upper, before, after]) => ({ address: value, text: `${before}${upper ? value.toUpperCase() : value}${after}` }));

test('the list is every entry trimmed and lowercased, and matching ignores case and padding', () => {
	fc.assert(
		fc.property(fc.array(typed(email), { minLength: 1, maxLength: 5 }), typed(email), (entries, probe) => {
			mocks.env.UNLIMITED_ACCESS_EMAILS = entries.map((entry) => entry.text).join(',');
			const listed = new Set(entries.map((entry) => entry.address));
			const parsed = unlimitedAccessEmails();
			expect([...parsed].sort()).toEqual([...listed].sort());
			expect(isComplimentaryEmail(parsed, probe.text)).toBe(listed.has(probe.address));
			for (const entry of entries) expect(isComplimentaryEmail(parsed, entry.text)).toBe(true);
		})
	);
});

test('a blank value exempts nobody and an unset one is an error', () => {
	fc.assert(
		fc.property(fc.array(padding, { maxLength: 4 }), (blank) => {
			mocks.env.UNLIMITED_ACCESS_EMAILS = blank.join('');
			expect(unlimitedAccessEmails().size).toBe(0);
		})
	);
	mocks.env.UNLIMITED_ACCESS_EMAILS = undefined;
	expect(() => unlimitedAccessEmails()).toThrow('UNLIMITED_ACCESS_EMAILS is not set');
});

test('a malformed entry is reported by its position and never by its value', () => {
	const malformed = fc.oneof(
		fc.constant(''),
		fc.stringMatching(/^zz[A-Z0-9]{4,8}$/),
		fc.stringMatching(/^zz[0-9]{4}@nodot$/),
		fc.stringMatching(/^zz[0-9]{4} x@a\.test$/),
		fc.stringMatching(/^zz[0-9]{4}@@a\.test$/)
	);
	fc.assert(
		fc.property(fc.array(email, { maxLength: 3 }), malformed, fc.array(email, { maxLength: 3 }), email, (before, bad, drawn, other) => {
			// An empty value on its own means an empty list, not a bad entry, so it gets a neighbour.
			const after = bad === '' && before.length + drawn.length === 0 ? [other] : drawn;
			mocks.env.UNLIMITED_ACCESS_EMAILS = [...before, bad, ...after].join(',');
			let message = '';
			try {
				unlimitedAccessEmails();
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toBe(`UNLIMITED_ACCESS_EMAILS entry ${before.length + 1} is not a valid email address`);
		})
	);
});

const role = fc.constantFrom('owner' as const, 'admin' as const, 'member' as const);
const ORGS = ['org-a', 'org-b'] as const;
// A small pool, so that listed addresses and members collide often.
const pooled = fc.constantFrom('ann@one.test', 'ben@one.test', 'cat@two.test', 'Dee@Two.TEST');
const worldArb = fc.record({
	members: fc.uniqueArray(fc.record({ org: fc.constantFrom(...ORGS), role, email: pooled }), { maxLength: 5, selector: (member) => `${member.org} ${member.role} ${member.email}` }),
	listed: fc.subarray(['ann@one.test', 'ben@one.test', 'cat@two.test', 'dee@two.test'])
});

async function seedWorld(members: { org: string; role: 'owner' | 'admin' | 'member'; email: string }[]): Promise<void> {
	await wipeTables(['memberships', 'organizations', 'users']);
	await testDb().db.insert(organizations).values(ORGS.map((id) => ({ id, name: id })));
	for (const [index, member] of members.entries()) {
		const userId = `user-${index}`;
		await testDb().db.insert(users).values({ id: userId, googleSub: `sub-${userId}`, email: member.email, displayName: userId });
		await testDb().db.insert(memberships).values({ userId, orgId: member.org, role: member.role });
	}
}

test('on the hosted deployment an org is exempt exactly when one of its own owners is listed', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, async ({ members, listed }) => {
			await seedWorld(members);
			mocks.env.UNLIMITED_ACCESS_EMAILS = listed.join(', ');
			for (const org of ORGS) {
				const owns = members.some((member) => member.org === org && member.role === 'owner' && listed.includes(member.email.toLowerCase()));
				expect(await orgHasUnlimitedAccess(testDb().db, org)).toBe(owns);
			}
		})
	);
});

test('self-hosted never reads the list; an unknown deployment or an unset hosted list throws instead of exempting', async () => {
	await fc.assert(
		fc.asyncProperty(worldArb, async ({ members, listed }) => {
			await seedWorld(members);
			mocks.env.MODERATY_DEPLOYMENT = 'self-hosted';
			mocks.env.UNLIMITED_ACCESS_EMAILS = undefined;
			expect(await orgHasUnlimitedAccess(testDb().db, 'org-a')).toBe(false);
			mocks.env.UNLIMITED_ACCESS_EMAILS = listed.join(',');
			expect(await orgHasUnlimitedAccess(testDb().db, 'org-a')).toBe(false);
			mocks.env.MODERATY_DEPLOYMENT = undefined;
			await expect(orgHasUnlimitedAccess(testDb().db, 'org-a')).rejects.toThrow('MODERATY_DEPLOYMENT must be set to official-hosted or self-hosted');
			mocks.env.MODERATY_DEPLOYMENT = 'official-hosted';
			mocks.env.UNLIMITED_ACCESS_EMAILS = undefined;
			await expect(orgHasUnlimitedAccess(testDb().db, 'org-a')).rejects.toThrow('UNLIMITED_ACCESS_EMAILS is not set');
		}),
		{ numRuns: 100 }
	);
});
