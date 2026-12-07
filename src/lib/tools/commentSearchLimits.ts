/** The comment searcher's per-visitor limit. The server enforces it (rateLimit.ts) and the page states it. */
export const COMMENT_SEARCH_LIMIT = { requests: 30, windowMinutes: 10 } as const;

export const COMMENT_SEARCH_LIMIT_COPY = `Each visitor gets ${COMMENT_SEARCH_LIMIT.requests} searches every ${COMMENT_SEARCH_LIMIT.windowMinutes} minutes`;
