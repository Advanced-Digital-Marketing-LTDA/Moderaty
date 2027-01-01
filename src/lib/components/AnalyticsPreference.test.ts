import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { parseMarketingClick } from '$lib/analytics-policy';
import { CONTACT_URL, GITHUB_URL, LOGIN_URL } from '$lib/landing/links';
import { withoutHtmlComments } from '../../routes/blogs/article-text';
import AnalyticsPreference from './AnalyticsPreference.svelte';
import Footer from './landing/Footer.svelte';
import Hero from './landing/Hero.svelte';
import FinalCta from './landing/FinalCta.svelte';
import Pricing from './landing/Pricing.svelte';
import PlanHosted from './landing/PlanHosted.svelte';
import PlanLifetime from './landing/PlanLifetime.svelte';
import PlanSelfHosted from './landing/PlanSelfHosted.svelte';
import PricingPlans from './landing/pricing/PricingPlans.svelte';

test('the server render offers no preference action before the stored choice can be read', () => {
	// There is no window on a server, so reading the choice during the render would throw.
	const before = render(AnalyticsPreference).body;
	const buttons = before.match(/<button[^>]*>/g)!;
	expect(buttons).toHaveLength(1);
	expect(buttons[0]).toContain('disabled');
	// Whatever a browser would have stored, the server output is the same and reads none of it.
	fc.assert(
		fc.property(fc.option(fc.string()), (stored) => {
			const getItem = vi.fn(() => stored);
			vi.stubGlobal('window', { localStorage: { getItem } });
			try {
				expect(render(AnalyticsPreference).body).toBe(before);
				expect(getItem).not.toHaveBeenCalled();
			} finally {
				vi.unstubAllGlobals();
			}
		})
	);
});

// Where each call to action reports its clicks from.
const PLACED: [() => string, string[]][] = [
	[() => render(Hero).body, ['connect_click hero']],
	[() => render(FinalCta).body, ['connect_click final_cta']],
	[() => render(PlanHosted).body, ['connect_click plan_hosted']],
	[() => render(PlanLifetime).body, ['connect_click plan_lifetime']],
	[() => render(PlanSelfHosted).body, ['source_click plan_self_hosted']],
	[() => render(Pricing).body, ['pricing_click home_pricing']],
	[() => render(PricingPlans).body, ['contact_click pricing_contact']],
	[() => render(Footer).body, ['contact_click footer', 'pricing_click footer', 'source_click footer']]
];

/** Where a click reported under each event has to lead. */
const LEADS_TO: Record<string, string> = { connect_click: LOGIN_URL, source_click: GITHUB_URL, pricing_click: '/pricing', contact_click: CONTACT_URL };

test('every call to action is marked with a reviewed event, leads where it says, and is attributed to the place it sits', () => {
	// In any order, so no placement depends on another having been drawn first.
	fc.assert(
		fc.property(fc.shuffledSubarray(PLACED, { minLength: PLACED.length }), (placed) => {
			for (const [markup, expected] of placed) {
				const marked: string[] = [];
				for (const [, href, name, placement] of markup().matchAll(/<a [^>]*href="([^"]*)" data-moderaty-event="([^"]*)" data-moderaty-placement="([^"]*)"/g)) {
					expect(parseMarketingClick(name, placement)).not.toBeNull();
					expect(href, `${name} ${placement}`).toBe(LEADS_TO[name]);
					marked.push(`${name} ${placement}`);
				}
				// PricingPlans holds the plan cards too, so other marks may sit beside its own.
				expect(marked).toEqual(expect.arrayContaining(expected));
			}
			expect(render(Hero).body).toContain('href="/pricing"');
		})
	);
});

test('the footer lets a visitor control measurement and read how it works', () => {
	fc.assert(
		fc.property(fc.option(fc.string()), (stored) => {
			vi.stubGlobal('window', { localStorage: { getItem: () => stored } });
			try {
				const control = withoutHtmlComments(render(AnalyticsPreference).body).trim();
				expect(control).toContain('href="/privacy#s12"');
				expect(withoutHtmlComments(render(Footer).body)).toContain(control);
			} finally {
				vi.unstubAllGlobals();
			}
		})
	);
});
