const COUNT = new Intl.NumberFormat('en-US');
const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'always' });

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
	['year', 365 * 24 * 3600],
	['month', 30 * 24 * 3600],
	['week', 7 * 24 * 3600],
	['day', 24 * 3600],
	['hour', 3600],
	['minute', 60]
];

export function formatCount(value: number): string {
	return COUNT.format(value);
}

/** "9 hours ago", "2 days ago". Anything under a minute old, or dated ahead of the clock, is "just now". */
export function relativeTime(iso: string, nowMs: number): string {
	const seconds = Math.floor((nowMs - Date.parse(iso)) / 1000);
	for (const [unit, size] of UNITS) {
		if (seconds >= size) return RELATIVE.format(-Math.floor(seconds / size), unit);
	}
	return 'just now';
}

/** The letter shown when a commenter has no avatar: the first letter or digit of the name, ignoring a leading @. */
export function avatarInitial(author: string): string {
	const match = author.replace(/^@/, '').match(/[\p{L}\p{N}]/u);
	if (!match) return '?';
	const upper = match[0].toUpperCase();
	// Some letters uppercase to two (ß becomes SS); the avatar shows one letter, so those keep their own form.
	return [...upper].length === 1 ? upper : match[0];
}

/** Cards fade in 0.05s apart within each batch; from the tenth card on, every card shares the tenth card's delay. */
export function revealDelaySeconds(indexInBatch: number): number {
	return Math.min(indexInBatch, 9) * 0.05;
}

/** Whether a line-clamped box hides part of its text. One pixel of slack absorbs sub-pixel rounding. */
export function isTruncated(box: { scrollHeight: number; clientHeight: number }): boolean {
	return box.scrollHeight > box.clientHeight + 1;
}

/** "1 minute", "7 minutes": whole minutes, rounded up, never below one. */
export function minutesLabel(seconds: number): string {
	const minutes = Math.max(1, Math.ceil(seconds / 60));
	return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}
