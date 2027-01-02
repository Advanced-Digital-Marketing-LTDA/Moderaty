import { publishedListing } from '$lib/server/publishing';
import type { PageServerLoad } from './$types';

/** The dated pages this index lists today. */
export const load: PageServerLoad = () => ({ published: publishedListing('guides', new Date()) });
