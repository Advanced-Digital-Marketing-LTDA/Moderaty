import { loadSearchPage } from '$lib/server/commentSearchPage';
import { APP_COMMENT_FINDER_PATH } from '$lib/tools/youtube-comment-search-content';
import type { PageServerLoad } from './$types';

/**
 * The comment finder inside the dashboard: the public finder's search on the account's daily allowance. No AI and
 * nothing stored beyond the allowance count, so it sits outside the billing gate.
 */
export const load: PageServerLoad = async ({ url, getClientAddress, parent }) => {
	// The layout signs the visitor in (or redirects) first; during a database outage it returns no user and the
	// maintenance overlay explains why nothing loads.
	const { user, maintenance } = await parent();
	if (maintenance || !user) return { search: null, allowance: { ok: false, failure: { kind: 'failed' } } as const };
	return loadSearchPage(url, { clientAddress: getClientAddress(), userId: user.id }, APP_COMMENT_FINDER_PATH);
};
