import type { AllowanceTier } from '$lib/tools/commentSearchTypes';

/** The comment searcher's per-visitor limit. The server enforces it (rateLimit.ts) and the page states it. */
export const COMMENT_SEARCH_LIMIT = { requests: 30, windowMinutes: 10 } as const;

export const COMMENT_SEARCH_LIMIT_COPY = `Each visitor gets ${COMMENT_SEARCH_LIMIT.requests} searches every ${COMMENT_SEARCH_LIMIT.windowMinutes} minutes`;

/**
 * Videos the comment finder loads per Pacific day: per visitor without an account, per free account (counted apart
 * from the visitor), and per account on a funded team.
 */
export const COMMENT_SEARCH_VIDEO_ALLOWANCE = { visitor: 3, free: 3, paid: 25 } as const satisfies Record<AllowanceTier, number>;

/** The YouTube Data API quota resets at midnight Pacific; the video allowance follows it. */
export const COMMENT_SEARCH_DAY_TIME_ZONE = 'America/Los_Angeles';
