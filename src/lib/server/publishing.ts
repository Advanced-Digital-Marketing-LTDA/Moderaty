import { SCHEDULED_PAGES, type ScheduledPage } from './scheduledPages';

const SAO_PAULO_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** The calendar date in America/Sao_Paulo at an instant, as YYYY-MM-DD. */
export function publishingDay(now: Date): string {
	return SAO_PAULO_DAY.format(now);
}

/** The dated pages whose day has started. */
export function publishedPages(now: Date): ScheduledPage[] {
	const today = publishingDay(now);
	return SCHEDULED_PAGES.filter((page) => page.publishOn <= today);
}

/** The live dated pages that one index page lists. */
export function publishedListing(listing: ScheduledPage['listing'], now: Date) {
	return publishedPages(now)
		.filter((page) => page.listing === listing)
		.map(({ path, title, description }) => ({ path, title, description }));
}

const routeOf = (path: string) => (path === '/' ? path : path.replace(/\/$/, ''));

/** Whether a route serves a dated page whose day has not started. */
export function isUnpublishedRoute(routeId: string | null, now: Date): boolean {
	const today = publishingDay(now);
	return SCHEDULED_PAGES.some((page) => routeOf(page.path) === routeId && page.publishOn > today);
}

function isCalendarDate(value: unknown): boolean {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

/**
 * Throw, naming every page at fault, unless each public page is either live
 * without a date or scheduled once with a real one.
 */
export function assertPagesDated(publicRoutes: readonly string[], undatedPaths: readonly string[]): void {
	const undated = new Set(undatedPaths.map(routeOf));
	const scheduled = SCHEDULED_PAGES.map((page) => routeOf(page.path));
	const problems = [
		...publicRoutes
			.filter((route) => !undated.has(route) && !scheduled.includes(route))
			.map((route) => `${route} has no publish date`),
		...SCHEDULED_PAGES.flatMap(({ path, publishOn }, index) => {
			const route = scheduled[index];
			return [
				...(isCalendarDate(publishOn) ? [] : [`${path} needs publishOn as a YYYY-MM-DD date, got ${JSON.stringify(publishOn)}`]),
				...(publicRoutes.includes(route) ? [] : [`${path} is scheduled but no public page serves it`]),
				...(undated.has(route) ? [`${path} is already live and cannot be scheduled`] : []),
				...(scheduled.indexOf(route) === index ? [] : [`${path} is scheduled twice`])
			];
		})
	];
	if (problems.length > 0) throw new Error(`Fix the publish dates in src/lib/server/scheduledPages.ts:\n- ${problems.join('\n- ')}`);
}
