import { describe, expect, test } from 'vitest';
import { avatarInitial, formatCount, isTruncated, minutesLabel, relativeTime, revealDelaySeconds } from './commentSearchFormat';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

describe('relativeTime', () => {
	test.each([
		[0, 'just now'],
		[59, 'just now'],
		[60, '1 minute ago'],
		[9 * 3600 + 1200, '9 hours ago'],
		[2 * 86400, '2 days ago'],
		[8 * 86400, '1 week ago'],
		[45 * 86400, '1 month ago'],
		[3 * 365 * 86400, '3 years ago']
	])('%i seconds old reads "%s"', (seconds, text) => {
		expect(relativeTime(ago(seconds), NOW)).toBe(text);
	});

	test('a date ahead of the clock reads "just now"', () => {
		expect(relativeTime(ago(-600), NOW)).toBe('just now');
	});
});

describe('formatCount', () => {
	test('groups thousands', () => {
		expect(formatCount(450409076)).toBe('450,409,076');
		expect(formatCount(7)).toBe('7');
	});
});

describe('avatarInitial', () => {
	test.each([
		['@larsvinterqvist3342', 'L'],
		['ricky', 'R'],
		['@ñandu', 'Ñ'],
		['@__42x', '4'],
		['@!!!', '?'],
		['ßeta', 'ß']
	])('%s shows %s', (author, initial) => {
		expect(avatarInitial(author)).toBe(initial);
	});
});

describe('revealDelaySeconds', () => {
	test('steps 0.05s for the first ten cards, then holds at the tenth card\'s delay so cards never appear out of order', () => {
		expect([0, 1, 9, 10, 25].map(revealDelaySeconds)).toEqual([0, 0.05, 0.45, 0.45, 0.45]);
	});
});

describe('minutesLabel', () => {
	test('rounds up to whole minutes and never shows zero', () => {
		expect([1, 59, 60, 61, 599].map(minutesLabel)).toEqual(['1 minute', '1 minute', '1 minute', '2 minutes', '10 minutes']);
	});
});

describe('isTruncated', () => {
	test('a clamped text taller than its box is truncated; one that fits, or rounds up by a pixel, is not', () => {
		expect(isTruncated({ scrollHeight: 160, clientHeight: 96 })).toBe(true);
		expect(isTruncated({ scrollHeight: 96, clientHeight: 96 })).toBe(false);
		expect(isTruncated({ scrollHeight: 97, clientHeight: 96 })).toBe(false);
	});
});
