import { HISTORY_MONTH_PRESETS, type HistoryWindow } from '$lib/historyWindow';

/**
 * True when a dry-run preview window starts before the channel was connected
 * (MD-109). Live runs only fetch comments posted after the connect time, so the
 * previewed comments older than it are never moderated unless the owner runs
 * Analyze history. Both values are ISO timestamps; a missing one returns false.
 */
export function previewReachesBeforeConnect(boundary: string | null | undefined, connectedAt: string | null | undefined): boolean {
	if (!boundary || !connectedAt) return false;
	return Date.parse(boundary) < Date.parse(connectedAt);
}

/**
 * The Analyze history window to preselect after a preview: the preview's own
 * window, or the longest history preset for an all-time preview.
 */
export function historyMonthsForPreview(window: HistoryWindow): (typeof HISTORY_MONTH_PRESETS)[number] {
	return window === 'all' ? HISTORY_MONTH_PRESETS[HISTORY_MONTH_PRESETS.length - 1] : window;
}
