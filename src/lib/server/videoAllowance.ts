import { and, count, eq, sql } from 'drizzle-orm';
import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import type * as schema from '$lib/server/db/schema';
import { publicToolVideoUses } from '$lib/server/db/schema';
import { visitorHash } from '$lib/server/rateLimit';
import { COMMENT_SEARCH_DAY_TIME_ZONE, COMMENT_SEARCH_VIDEO_ALLOWANCE } from '$lib/tools/commentSearchLimits';
import type { AllowanceTier, VideoAllowance } from '$lib/tools/commentSearchTypes';

/**
 * The comment finder's daily video allowance. A visitor is an HMAC of the client IP and an account an HMAC of its
 * id, both keyed with ENCRYPTION_KEY, so the table holds neither. A day is a Pacific calendar day, matching the
 * YouTube quota reset. Each claim also deletes a bounded batch of rows from past days.
 */

/** Who is asking: a signed-in account, or a visitor known only by IP address. */
export interface FinderRequester {
	clientAddress: string;
	userId: string | null;
}

/** A requester whose account's billing is known: `paid` when one of its teams is funded (billing/ingestion.ts). */
export interface AllowanceRequester {
	clientAddress: string;
	account: { userId: string; paid: boolean } | null;
}

type AllowanceDb = LibSQLDatabase<typeof schema>;

/** Rows swept per claim. */
const SWEEP_BATCH = 50;

const PACIFIC_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: COMMENT_SEARCH_DAY_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** The Pacific calendar day of an instant, as YYYY-MM-DD. */
export function pacificDay(nowMs: number): string {
	return PACIFIC_DAY.format(new Date(nowMs));
}

/** Free and paid accounts share one count, so upgrading during the day keeps the videos already used. */
function subject(requester: AllowanceRequester): { scope: string; subjectHash: string; limit: number; tier: AllowanceTier } {
	if (requester.account) {
		const tier = requester.account.paid ? 'paid' : 'free';
		return { scope: 'comment-search-account', subjectHash: visitorHash(`account:${requester.account.userId}`), limit: COMMENT_SEARCH_VIDEO_ALLOWANCE[tier], tier };
	}
	return { scope: 'comment-search-visitor', subjectHash: visitorHash(requester.clientAddress), limit: COMMENT_SEARCH_VIDEO_ALLOWANCE.visitor, tier: 'visitor' };
}

async function usedToday(db: AllowanceDb, scope: string, subjectHash: string, day: string): Promise<number> {
	const row = await db
		.select({ used: count() })
		.from(publicToolVideoUses)
		.where(and(eq(publicToolVideoUses.scope, scope), eq(publicToolVideoUses.subjectHash, subjectHash), eq(publicToolVideoUses.day, day)))
		.get();
	if (!row) throw new Error('video allowance count returned no row');
	return row.used;
}

/** How many videos the requester has loaded today, and how many they get. */
export async function readVideoAllowance(db: AllowanceDb, requester: AllowanceRequester, nowMs: number): Promise<VideoAllowance> {
	const who = subject(requester);
	return { used: await usedToday(db, who.scope, who.subjectHash, pacificDay(nowMs)), limit: who.limit, tier: who.tier };
}

/**
 * Counts the video against the requester's allowance for today. A video already counted today is always allowed;
 * a new one only while the allowance has room. The insert checks the count in the same statement, so two parallel
 * claims can't both take the last slot.
 */
export async function claimVideo(db: AllowanceDb, requester: AllowanceRequester, videoId: string, nowMs: number): Promise<{ allowed: boolean; allowance: VideoAllowance }> {
	const who = subject(requester);
	const day = pacificDay(nowMs);
	await db.run(sql`DELETE FROM public_tool_video_uses WHERE rowid IN (SELECT rowid FROM public_tool_video_uses WHERE day < ${day} LIMIT ${SWEEP_BATCH})`);
	await db.run(sql`
		INSERT INTO public_tool_video_uses (scope, subject_hash, day, video_id)
		SELECT ${who.scope}, ${who.subjectHash}, ${day}, ${videoId}
		WHERE (SELECT COUNT(*) FROM public_tool_video_uses WHERE scope = ${who.scope} AND subject_hash = ${who.subjectHash} AND day = ${day}) < ${who.limit}
		ON CONFLICT DO NOTHING`);
	const claimed = await db
		.select({ videoId: publicToolVideoUses.videoId })
		.from(publicToolVideoUses)
		.where(and(eq(publicToolVideoUses.scope, who.scope), eq(publicToolVideoUses.subjectHash, who.subjectHash), eq(publicToolVideoUses.day, day), eq(publicToolVideoUses.videoId, videoId)))
		.get();
	const allowance = { used: await usedToday(db, who.scope, who.subjectHash, day), limit: who.limit, tier: who.tier };
	return { allowed: claimed !== undefined, allowance };
}

/** Gives back a claim for a video YouTube said doesn't exist, so a mistyped link doesn't use up a slot. */
export async function releaseVideo(db: AllowanceDb, requester: AllowanceRequester, videoId: string, nowMs: number): Promise<void> {
	const who = subject(requester);
	await db
		.delete(publicToolVideoUses)
		.where(and(eq(publicToolVideoUses.scope, who.scope), eq(publicToolVideoUses.subjectHash, who.subjectHash), eq(publicToolVideoUses.day, pacificDay(nowMs)), eq(publicToolVideoUses.videoId, videoId)));
}
