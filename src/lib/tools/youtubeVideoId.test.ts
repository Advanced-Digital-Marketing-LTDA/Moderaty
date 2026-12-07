import { describe, expect, test } from 'vitest';
import { isVideoId, parseYoutubeVideoId } from './youtubeVideoId';

const ID = 'jNQXAC9IVRw';

describe('parseYoutubeVideoId', () => {
	test.each([
		[ID],
		[`  ${ID}  `],
		[`https://www.youtube.com/watch?v=${ID}`],
		[`https://www.youtube.com/watch?feature=share&v=${ID}&t=42s`],
		[`youtube.com/watch?v=${ID}`],
		[`http://m.youtube.com/watch?v=${ID}`],
		[`https://music.youtube.com/watch?v=${ID}&list=RD`],
		[`https://gaming.youtube.com/watch?v=${ID}`],
		[`https://www.youtube.com/shorts/${ID}`],
		[`https://www.youtube.com/shorts/${ID}?feature=share`],
		[`https://www.youtube.com/embed/${ID}`],
		[`https://www.youtube.com/live/${ID}?si=abc`],
		[`https://youtu.be/${ID}`],
		[`youtu.be/${ID}?t=3`],
		[`HTTPS://WWW.YOUTUBE.COM/watch?v=${ID}`]
	])('reads the video ID from %s', (input) => {
		expect(parseYoutubeVideoId(input)).toBe(ID);
	});

	test.each([
		[''],
		['   '],
		['hello world'],
		['jNQXAC9IVR'],
		['jNQXAC9IVRww'],
		['jNQXAC9IV!w'],
		[`https://www.youtube.com/watch?v=${ID}x`],
		['https://www.youtube.com/watch'],
		[`https://www.youtube.com/channel/${ID}`],
		[`https://www.youtube.com/@${ID}`],
		['https://www.youtube.com/shorts/'],
		[`https://vimeo.com/watch?v=${ID}`],
		[`https://youtube.com.evil.example/watch?v=${ID}`],
		[`https://notyoutu.be/${ID}`],
		[`ftp://youtu.be/${ID}`],
		[`javascript:alert(1)//youtu.be/${ID}`]
	])('rejects %s', (input) => {
		expect(parseYoutubeVideoId(input)).toBeNull();
	});
});

describe('isVideoId', () => {
	test('accepts exactly 11 URL-safe base64 characters', () => {
		expect(isVideoId('a-b_C1d2E3f')).toBe(true);
		expect(isVideoId('a-b_C1d2E3')).toBe(false);
		expect(isVideoId('a-b_C1d2E3f4')).toBe(false);
		expect(isVideoId('a b_C1d2E3f')).toBe(false);
	});
});
