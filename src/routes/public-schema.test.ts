import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import Homepage from './+page.svelte';
import PricingPage from './pricing/+page.svelte';
import { MONTHLY_PLAN_USD } from '$lib/landing/cost';
import { HOMEPAGE_FAQ_ENTRIES } from '$lib/landing/faq';
import { PRICING_FAQ_ENTRIES } from '$lib/landing/pricing-faq';
import { publicSoftwareSchema } from '$lib/landing/public-schema';

const OFFICIAL = 'https://moderaty.com';
const state = vi.hoisted(() => ({ origin: '', requestHost: 'untrusted-request.example' }));
vi.mock('$app/state', () => ({
	page: {
		get data() { return { locale: 'en', canonical: new URL('/pricing', state.origin).href }; },
		get url() { return new URL(`https://${state.requestHost}/pricing`); }
	}
}));

type Node = Record<string, unknown> & { '@type': string; '@id'?: string };

const pages = [
	[() => render(Homepage, { props: { data: { siteOrigin: state.origin, locale: 'en' as const, canonical: null } } }), HOMEPAGE_FAQ_ENTRIES],
	[() => render(PricingPage), PRICING_FAQ_ENTRIES]
] as const;

function read(renderPage: (typeof pages)[number][0], origin: string) {
	state.origin = origin;
	const { head, body } = renderPage();
	const documents = [...head.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((match) => JSON.parse(match[1]));
	const nodes: Node[] = documents.flatMap((item) => item['@graph'] ?? [item]);
	const only = (type: string) => {
		const found = nodes.filter((node) => node['@type'] === type);
		expect(found, type).toHaveLength(1);
		return found[0];
	};
	return { documents, nodes, only, body };
}

const otherOrigin = fc.oneof(
	fc.domain().filter((host) => host !== 'moderaty.com').map((host) => `https://${host}`),
	fc.domain().map((host) => `https://moderaty.com.${host}`),
	fc.constantFrom('http://moderaty.com', 'https://www.moderaty.com', 'https://moderaty.com:8443'),
	fc.integer({ min: 1024, max: 65535 }).map((port) => `http://localhost:${port}`)
);

/** Profiles, ratings and live availability we have no evidence for. */
const UNVERIFIED = ['sameAs', 'aggregateRating', 'review', 'ratingValue', 'availability', 'inventoryLevel', 'priceValidUntil'];
const keys = (value: unknown): string[] =>
	value && typeof value === 'object' ? Object.entries(value).flatMap(([key, inner]) => [key, ...keys(inner)]) : [];

test('every deployment describes the software at its own address with the visible FAQ', () => {
	fc.assert(
		fc.property(fc.oneof(fc.constant(OFFICIAL), otherOrigin), (origin) => {
			for (const [renderPage, entries] of pages) {
				const { documents, only, body } = read(renderPage, origin);
				const stated = keys(documents);
				expect(stated.filter((key) => UNVERIFIED.includes(key))).toEqual([]);
				const software = only('SoftwareApplication');
				expect(software.url).toBe(new URL('/', origin).href);
				// The page publishes the shared description of the software, nothing added or dropped.
				expect(documents).toContainEqual(publicSoftwareSchema(origin, software.description as string));
				expect(only('FAQPage').mainEntity).toEqual(entries.map(({ q, a }) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })));
				for (const { q } of entries) expect(body).toContain(q);
			}
		}),
		{ numRuns: 100 }
	);
});

test('only the official site names an operator or sells anything', () => {
	fc.assert(
		fc.property(otherOrigin, (origin) => {
			for (const [renderPage] of pages) {
				const { documents, nodes } = read(renderPage, origin);
				expect(nodes.map((node) => node['@type'])).not.toContain('Organization');
				for (const node of nodes) {
					expect(node).not.toHaveProperty('offers');
					expect(node).not.toHaveProperty('publisher');
				}
				expect(JSON.stringify(documents)).not.toContain(`${OFFICIAL}/`);
			}
		}),
		{ numRuns: 100 }
	);
});

test('on the official site every reference resolves and every offer matches what pricing shows', () => {
	// Whatever host the request claims to be for, the official site describes itself.
	fc.assert(
		fc.property(fc.domain(), (requestHost) => {
			state.requestHost = requestHost;
			const pricing = read(pages[1][0], OFFICIAL).body;
			for (const [renderPage] of pages) {
				const { nodes, only } = read(renderPage, OFFICIAL);
				const organization = only('Organization');
				const offers = only('SoftwareApplication').offers as Node[];
				const identities = [...nodes, ...offers].map((node) => node['@id']).filter(Boolean);
				expect(new Set(identities).size).toBe(identities.length);
				for (const node of [...nodes, ...offers]) {
					for (const value of Object.values(node)) {
						const reference = value as { '@id'?: string; '@type'?: string } | null;
						if (reference?.['@id'] && !reference['@type']) expect(identities).toContain(reference['@id']);
					}
				}
				expect(only('WebSite').publisher).toEqual({ '@id': organization['@id'] });
				expect(only('SoftwareApplication').publisher).toEqual({ '@id': organization['@id'] });
				expect(offers.length).toBeGreaterThan(0);
				for (const offer of offers) {
					expect(offer.seller).toEqual({ '@id': organization['@id'] });
					expect(offer.url).toBe(`${OFFICIAL}/pricing`);
					expect(pricing).toContain(`$${offer.price}`);
					const unit = offer.priceSpecification as { price: string; referenceQuantity: object } | undefined;
					if (unit) {
						expect([offer.price, unit.price]).toEqual([String(MONTHLY_PLAN_USD), String(MONTHLY_PLAN_USD)]);
						// Billed per month.
						expect(unit.referenceQuantity).toMatchObject({ value: 1, unitCode: 'MON' });
					}
				}
				expect(offers.filter((offer) => offer.priceSpecification)).toHaveLength(1);
			}
		})
	);
});
