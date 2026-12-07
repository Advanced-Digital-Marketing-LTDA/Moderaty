/** A YouTube video ID: 11 characters from YouTube's URL-safe base64 alphabet. */
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Hosts whose links carry a video: youtube.com and its m., music. and gaming. subdomains. */
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'gaming.youtube.com']);

/** Path prefixes on those hosts that put the video ID in the next path segment. */
const ID_PATH_PREFIXES = new Set(['shorts', 'embed', 'live']);

export function isVideoId(value: string): boolean {
	return VIDEO_ID.test(value);
}

function parseLink(input: string): URL | null {
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
	if (!URL.canParse(withScheme)) return null;
	const url = new URL(withScheme);
	return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
}

function idFromLink(url: URL): string | null {
	const host = url.hostname.toLowerCase();
	const segments = url.pathname.split('/').filter(Boolean);
	if (host === 'youtu.be') return segments[0] ?? null;
	if (!YOUTUBE_HOSTS.has(host)) return null;
	if (segments[0] === 'watch') return url.searchParams.get('v');
	if (segments.length >= 2 && ID_PATH_PREFIXES.has(segments[0])) return segments[1];
	return null;
}

/**
 * Turns what a visitor pasted into a video ID: a bare 11-character ID, or a watch, shorts, embed or live link on
 * youtube.com (www., m., music. or gaming.), or a youtu.be link, with or without the scheme. Anything else is null.
 */
export function parseYoutubeVideoId(raw: string): string | null {
	const input = raw.trim();
	if (!input) return null;
	if (isVideoId(input)) return input;
	const url = parseLink(input);
	if (!url) return null;
	const id = idFromLink(url);
	return id !== null && isVideoId(id) ? id : null;
}
