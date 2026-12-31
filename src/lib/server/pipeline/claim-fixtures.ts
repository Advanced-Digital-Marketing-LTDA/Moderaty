/** Test-only fixtures for owner decisions that are recorded but not yet settled. */
import { eq } from 'drizzle-orm';
import { auditLog, channels, comments, organizations } from '$lib/server/db/schema';
import { TEST_OWNER, testDb } from '$lib/server/testdb';

export const CLAIM_CHANNEL = 'UC1';
export const AT = '2026-01-01T00:00:00.000Z';

export async function seedOwnedChannel() {
	await testDb().db.insert(organizations).values({ id: TEST_OWNER.orgId, name: 'Org' });
	await testDb().db.insert(channels).values({ id: CLAIM_CHANNEL, userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 'Channel', refreshTokenEnc: 'grant' });
}

export async function seedComment(id: string, values: Partial<typeof comments.$inferInsert> = {}) {
	await testDb().db.insert(comments).values({ id, channelId: CLAIM_CHANNEL, text: 'words', publishedAt: AT, status: 'pending', decidedBy: 'none', ...values });
}

export async function seedAudit(commentId: string, action: string, values: Partial<typeof auditLog.$inferInsert> = {}): Promise<number> {
	const [row] = await testDb().db.insert(auditLog).values({ channelId: CLAIM_CHANNEL, commentId, action, actor: 'user', reason: 'manual review', createdAt: AT, ...values }).returning({ id: auditLog.id });
	return row.id;
}

/** A comment left restoring by an owner's `action` that never settled; returns the bound intent id. */
export async function seedClaim(id: string, action: string): Promise<number> {
	await seedComment(id, { status: 'restoring', decidedBy: 'human' });
	const intent = await seedAudit(id, action);
	await testDb().db.update(comments).set({ restoreIntentId: intent }).where(eq(comments.id, id));
	return intent;
}

export async function commentRow(id: string) {
	return (await testDb().db.select().from(comments).where(eq(comments.id, id)).get())!;
}
