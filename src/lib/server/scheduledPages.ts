export type ScheduledPage = {
	/** The address the page is served at, with its final slash. */
	path: string;
	title: string;
	description: string;
	/** The It's a Plan due date, YYYY-MM-DD. The page goes live when this day starts in America/Sao_Paulo. */
	publishOn: string;
	/** The index page that lists it, or null when no index does. */
	listing: 'blogs' | 'guides' | null;
};

// Every page added after January 2, 2027. An entry stays here once its day has passed.
export const SCHEDULED_PAGES: readonly ScheduledPage[] = [];
