import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { analyticsPageUrl, buildPagePayload, isAnalyticsPage, parseMarketingClick } from './analytics-policy';
import { HATE_COMMENTS } from './blogs/hate-comments';

const ORIGIN = 'https://moderaty.example';
const config = { umamiUrl: 'https://collector.example', websiteId: '11111111-2222-4333-8444-555555555555', hostname: 'moderaty.example' };

// What may be measured.
const PUBLIC = ['/', '/pricing', '/privacy', '/terms', '/dpa', '/blogs/', HATE_COMMENTS.path];
const APPROVED: [string, string[]][] = [
	['utm_source', ['google', 'youtube', 'instagram', 'facebook', 'linkedin', 'newsletter']],
	['utm_medium', ['organic', 'social', 'cpc', 'email', 'referral']]
];
const SECRET_KEYS = ['code', 'state', 'token', 'access_token', 'refresh_token', 'id_token', 'email', 'invite', 'session', 'password', 'reset', 'verification'];

const value = fc.constantFrom(...APPROVED.flatMap(([, values]) => values), 'Google', ' google', 'secret', 'alice@example.com', 'launch', '');
const param = fc.tuple(fc.constantFrom('utm_source', 'utm_medium', 'utm_campaign', 'gclid', 'fbclid', 'ref'), value);
const params = fc.array(param, { maxLength: 6 });
const fragment = fc.constantFrom('', '#', '#secret', '#token=secret');
const publicPath = fc.constantFrom(...PUBLIC);

const address = (path: string, query: [string, string][], hash = '', base = ORIGIN) => {
	const url = new URL(path, base);
	url.search = new URLSearchParams(query).toString();
	url.hash = hash;
	return url;
};

/** A sensitive key as it might arrive, in any casing and possibly with a letter percent-encoded. */
const secretKey = fc.tuple(fc.constantFrom(...SECRET_KEYS), fc.nat(100), fc.nat(100), fc.boolean()).map(([key, upper, encoded, encode]) => {
	const letters = [...key];
	letters[upper % letters.length] = letters[upper % letters.length].toUpperCase();
	const at = encoded % letters.length;
	if (encode) letters[at] = `%${letters[at].charCodeAt(0).toString(16)}`;
	return letters.join('');
});

/** Addresses on the site that must never be measured. */
const unmeasured = fc.oneof(
	fc.tuple(fc.constantFrom('/login', '/consent', '/dashboard', '/contact', '/contact/verify', '/invite/secret', '/pricing/', '/Pricing', '/blog', '/blogs', '/blogs/unreviewed/', HATE_COMMENTS.path.slice(0, -1)), params).map(([path, query]) => address(path, query).href),
	fc.webPath().filter((path) => path !== '' && !PUBLIC.includes(path)).map((path) => new URL(`.${path}`, `${ORIGIN}/`).href).filter((href) => !PUBLIC.includes(new URL(href).pathname)),
	fc.tuple(publicPath, params, secretKey, value, fc.nat(6)).map(([path, query, key, secret, at]) => {
		const parts = query.map((pair) => new URLSearchParams([pair]).toString());
		parts.splice(at % (parts.length + 1), 0, `${key}=${secret}`);
		return `${ORIGIN}${path}?${parts.join('&')}`;
	}),
	fc.tuple(fc.constantFrom('user', 'user:secret', ':secret'), publicPath).map(([who, path]) => `https://${who}@moderaty.example${path}`)
);

test('a public page is measured as its path and only the approved campaign values, with a title fixed per page', () => {
	const titles = PUBLIC.map((path) => buildPagePayload(address(path, []), '', config)!.title);
	expect(new Set(titles).size).toBe(PUBLIC.length);
	expect(titles.every(Boolean)).toBe(true);
	expect(titles[PUBLIC.indexOf(HATE_COMMENTS.path)]).toBe(HATE_COMMENTS.title);
	fc.assert(
		fc.property(publicPath, params, fragment, (path, query, hash) => {
			const kept = new URLSearchParams();
			for (const [key, approved] of APPROVED) {
				const given = query.filter(([name]) => name === key);
				if (given.length === 1 && approved.includes(given[0][1])) kept.set(key, given[0][1]);
			}
			const expected = kept.size ? `${path}?${kept}` : path;
			const url = address(path, query, hash);
			expect(isAnalyticsPage(url)).toBe(true);
			expect(analyticsPageUrl(url)).toBe(expected);
			expect(buildPagePayload(url, '', config)).toStrictEqual({
				website: config.websiteId, hostname: config.hostname, url: expected, title: titles[PUBLIC.indexOf(path)], referrer: ''
			});
		}),
		{ numRuns: 500 }
	);
});

test('private pages, sensitive queries, embedded credentials and other protocols are never measured', () => {
	const odd = fc.tuple(fc.constantFrom('ftp:', 'ws:', 'wss:', 'file:'), publicPath).map(([protocol, path]) => `${protocol}//moderaty.example${path}`);
	fc.assert(
		fc.property(fc.oneof(unmeasured, odd), (href) => {
			const url = new URL(href);
			expect(isAnalyticsPage(url)).toBe(false);
			expect(analyticsPageUrl(url)).toBeNull();
			expect(buildPagePayload(url, '', config)).toBeNull();
		}),
		{ numRuns: 1000 }
	);
});

test('nothing is built for a site the configuration was not made for', () => {
	fc.assert(
		fc.property(publicPath, fc.domain().filter((host) => host !== config.hostname), (path, host) => {
			expect(buildPagePayload(new URL(path, `https://${host}`), '', config)).toBeNull();
		})
	);
});

test('a referrer is reduced to another site’s origin, and one that came from a private page stops measurement', () => {
	const build = (referrer: string) => buildPagePayload(address('/', []), referrer, config);
	const elsewhere = fc.tuple(fc.constantFrom('https', 'http'), fc.domain().filter((host) => host !== config.hostname), fc.constantFrom('', ':8443'), fc.constantFrom('', 'user:secret@'), params, fragment)
		.map(([protocol, host, port, who, query, hash]) => address('/private', query, hash, `${protocol}://${who}${host}${port}`));
	fc.assert(
		fc.property(elsewhere, (from) => {
			expect(build(from.href)?.referrer).toBe(from.origin);
		})
	);
	const silent = fc.oneof(
		fc.constant(''),
		fc.tuple(publicPath, params, fragment).map(([path, query, hash]) => address(path, query, hash).href),
		fc.constantFrom('ftp://external.example/secret', 'mailto:a@external.example', 'android-app://com.example/secret')
	);
	fc.assert(
		fc.property(silent, (from) => {
			expect(build(from)?.referrer).toBe('');
		})
	);
	const unsafe = fc.oneof(unmeasured, fc.string({ minLength: 1 }).filter((text) => !URL.canParse(text)));
	fc.assert(
		fc.property(unsafe, (from) => {
			expect(build(from)).toBeNull();
		})
	);
});

test('a click counts only as a reviewed event in one of its reviewed places', () => {
	// Reviewed by place: the events that may be reported from it.
	const REVIEWED = new Map<string, string[]>([
		['nav', ['connect_click', 'pricing_click', 'source_click']],
		['nav_mobile', ['connect_click', 'pricing_click', 'source_click']],
		['hero', ['connect_click']],
		['final_cta', ['connect_click']],
		['plan_hosted', ['connect_click']],
		['plan_lifetime', ['connect_click']],
		['plan_self_hosted', ['source_click']],
		['home_pricing', ['pricing_click']],
		['footer', ['pricing_click', 'source_click', 'contact_click']],
		['pricing_contact', ['contact_click']]
	]);
	const events = [...new Set([...REVIEWED.values()].flat())];
	const other = fc.oneof(fc.string(), fc.constantFrom('login', '__proto__', 'constructor', 'toString', 'NAV', 'token=secret', ''), fc.constant(null));
	const name = fc.oneof(fc.constantFrom(...events), other);
	const place = fc.oneof(fc.constantFrom(...REVIEWED.keys()), other);
	fc.assert(
		fc.property(name, place, (event, placement) => {
			const reviewed = event !== null && placement !== null && (REVIEWED.get(placement)?.includes(event) ?? false);
			expect(parseMarketingClick(event, placement)).toStrictEqual(reviewed ? { name: event, placement } : null);
		}),
		{ numRuns: 100 }
	);
	// Every pair of a reviewed event and a reviewed place, so that none depends on chance.
	fc.assert(
		fc.property(fc.shuffledSubarray(events, { minLength: events.length }), fc.shuffledSubarray([...REVIEWED.keys()], { minLength: REVIEWED.size }), (allEvents, allPlaces) => {
			for (const event of allEvents) {
				for (const placement of allPlaces) {
					expect(parseMarketingClick(event, placement)).toStrictEqual(REVIEWED.get(placement)!.includes(event) ? { name: event, placement } : null);
				}
			}
		})
	);
});
