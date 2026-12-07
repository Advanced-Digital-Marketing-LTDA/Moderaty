import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import { env } from '$env/dynamic/private';
import type * as schema from '$lib/server/db/schema';
import { publicToolRateLimits } from '$lib/server/db/schema';
import { COMMENT_SEARCH_LIMIT } from '$lib/tools/commentSearchLimits';

/**
 * Fixed-window request limits for public tools. A visitor is an HMAC of the client IP keyed with ENCRYPTION_KEY,
 * so the table never holds an IP. Each call also deletes a bounded batch of rows whose window ended, so hashes
 * are kept only while a window is open.
 */

export interface RateLimitRule {
	scope: string;
	limit: number;
	windowMs: number;
}

export interface RateLimitResult {
	allowed: boolean;
	/** Seconds until the visitor's window resets; 0 while allowed. */
	retryAfterSeconds: number;
}

/** The comment searcher: every YouTube request a visitor triggers counts (video loads, searches and further pages). */
export const COMMENT_SEARCH_RATE_LIMIT: RateLimitRule = {
	scope: 'comment-search',
	limit: COMMENT_SEARCH_LIMIT.requests,
	windowMs: COMMENT_SEARCH_LIMIT.windowMinutes * 60_000
};

/** Rows swept per call. */
const SWEEP_BATCH = 50;

type RateLimitDb = LibSQLDatabase<typeof schema>;

/** Hex HMAC-SHA256 of the client address. A missing ENCRYPTION_KEY or address fails loudly. */
export function visitorHash(clientAddress: string): string {
	if (!env.ENCRYPTION_KEY) throw new Error('ENCRYPTION_KEY is required to rate-limit public tools');
	if (!clientAddress) throw new Error('the client address is required to rate-limit public tools');
	return createHmac('sha256', env.ENCRYPTION_KEY).update(clientAddress).digest('hex');
}

/** Counts one request for the visitor and says whether it is within the rule's limit. */
export async function consumeRateLimit(db: RateLimitDb, rule: RateLimitRule, clientAddress: string, nowMs: number): Promise<RateLimitResult> {
	const hash = visitorHash(clientAddress);
	const nowIso = new Date(nowMs).toISOString();
	const cutoffIso = new Date(nowMs - rule.windowMs).toISOString();
	await db.run(
		sql`DELETE FROM public_tool_rate_limits WHERE rowid IN (SELECT rowid FROM public_tool_rate_limits WHERE window_start <= ${cutoffIso} LIMIT ${SWEEP_BATCH})`
	);
	// Both CASE expressions read the row as it was before this update, so an expired window restarts at 1.
	const row = await db
		.insert(publicToolRateLimits)
		.values({ scope: rule.scope, visitorHash: hash, windowStart: nowIso, count: 1 })
		.onConflictDoUpdate({
			target: [publicToolRateLimits.scope, publicToolRateLimits.visitorHash],
			set: {
				count: sql`CASE WHEN ${publicToolRateLimits.windowStart} <= ${cutoffIso} THEN 1 ELSE ${publicToolRateLimits.count} + 1 END`,
				windowStart: sql`CASE WHEN ${publicToolRateLimits.windowStart} <= ${cutoffIso} THEN ${nowIso} ELSE ${publicToolRateLimits.windowStart} END`
			}
		})
		.returning({ count: publicToolRateLimits.count, windowStart: publicToolRateLimits.windowStart })
		.get();
	if (!row) throw new Error('rate limit upsert returned no row');
	if (row.count <= rule.limit) return { allowed: true, retryAfterSeconds: 0 };
	const resetMs = Date.parse(row.windowStart) + rule.windowMs;
	return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((resetMs - nowMs) / 1000)) };
}
