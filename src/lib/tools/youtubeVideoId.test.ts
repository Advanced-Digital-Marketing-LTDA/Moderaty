import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { isVideoId, parseYoutubeVideoId } from './youtubeVideoId';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
const chars = (from: string, length: fc.StringConstraints) => fc.string({ unit: fc.constantFrom(...from), ...length });
const videoId = chars(ALPHABET, { minLength: 11, maxLength: 11 });
/** Text that is not an ID: the wrong length, or a character outside the alphabet. */
const notId = fc.oneof(
	chars(ALPHABET, { minLength: 1, maxLength: 10 }),
	chars(ALPHABET, { minLength: 12, maxLength: 20 }),
	fc.tuple(chars(ALPHABET, { minLength: 10, maxLength: 10 }), fc.constantFrom('!', '.', ' ', '~', 'é', '+'), fc.nat(10)).map(([base, odd, at]) => base.slice(0, at) + odd + base.slice(at))
);

/** Upper-cases some of the letters, as a pasted scheme or host may be. */
const anyCase = (text: string) =>
	fc.array(fc.boolean(), { minLength: text.length, maxLength: text.length }).map((upper) => [...text].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join(''));
const scheme = fc.constantFrom('', 'http://', 'https://').chain(anyCase);
const youtubeHost = fc.constantFrom('youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'gaming.youtube.com').chain(anyCase);
const shortHost = anyCase('youtu.be');
// Some carry another full address in the query, which must not be taken for the link's own scheme.
const extra = fc.constantFrom('', '&t=42s', '&feature=share', '&list=RD', '&next=https://example.com/a');
const tail = fc.constantFrom('', '?si=abc', '?feature=share', '/', '?ref=https://example.com');

/** A YouTube link whose video slot holds `id`. */
const link = (id: fc.Arbitrary<string>) =>
	fc.oneof(
		fc.tuple(scheme, youtubeHost, id, extra).map(([s, host, v, rest]) => `${s}${host}/watch?v=${v}${rest}`),
		fc.tuple(scheme, youtubeHost, id, extra).map(([s, host, v, rest]) => `${s}${host}/watch?feature=share${rest}&v=${v}`),
		fc.tuple(scheme, youtubeHost, fc.constantFrom('shorts', 'embed', 'live'), id, tail).map(([s, host, kind, v, rest]) => `${s}${host}/${kind}/${v}${rest}`),
		fc.tuple(scheme, shortHost, id, tail).map(([s, host, v, rest]) => `${s}${host}/${v}${rest}`)
	);

test('a bare ID or a YouTube video link, in any of its forms, gives that ID', () => {
	const pasted = videoId.chain((id) => fc.tuple(fc.constant(id), fc.oneof(fc.constant(id), link(fc.constant(id)))));
	fc.assert(
		fc.property(pasted, fc.constantFrom('', ' ', '\n'), ([id, input], space) => {
			expect(parseYoutubeVideoId(`${space}${input}${space}`)).toBe(id);
		}),
		{ numRuns: 500 }
	);
});

test('anything else is refused: a malformed ID, another site or scheme, or a page that is not a video', () => {
	const elsewhere = fc.oneof(
		fc.tuple(fc.constantFrom('vimeo.com', 'youtube.com.evil.example', 'notyoutu.be', 'notyoutube.com', 'studio.youtube.com'), videoId).map(([host, id]) => `https://${host}/watch?v=${id}`),
		fc.tuple(fc.constantFrom('ftp://', 'javascript://', 'file://'), videoId).map(([s, id]) => `${s}youtu.be/${id}`),
		fc.tuple(youtubeHost, fc.constantFrom('channel/', '@', 'c/', 'user/', 'playlist/', ''), videoId).map(([host, page, id]) => `https://${host}/${page}${id}`),
		fc.tuple(youtubeHost, fc.constantFrom('watch', 'shorts/', 'embed', 'live/', '')).map(([host, page]) => `https://${host}/${page}`),
		fc.constantFrom('', '   ', 'https://youtu.be/', 'https://[', 'hello world')
	);
	fc.assert(
		fc.property(fc.oneof(notId, link(notId), elsewhere), (input) => {
			expect(parseYoutubeVideoId(input)).toBeNull();
		}),
		{ numRuns: 1000 }
	);
});

test('an ID is exactly eleven URL-safe characters, and the parser never returns anything else', () => {
	fc.assert(
		fc.property(fc.oneof(videoId, notId, fc.string()), (text) => {
			expect(isVideoId(text)).toBe(text.length === 11 && [...text].every((c) => ALPHABET.includes(c)));
			const found = parseYoutubeVideoId(text);
			if (found !== null) expect(isVideoId(found)).toBe(true);
		})
	);
});
