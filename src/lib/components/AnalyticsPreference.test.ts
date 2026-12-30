import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import { parseMarketingClick } from '$lib/analytics-policy';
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
	// There is no window here, so reading the choice during the render would throw.
	const buttons = render(AnalyticsPreference).body.match(/<button[^>]*>/g)!;
	expect(buttons).toHaveLength(1);
	expect(buttons[0]).toContain('disabled');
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

test('every call to action is marked with a reviewed event, attributed to the place it sits', () => {
	for (const [markup, expected] of PLACED) {
		const marked = [...markup().matchAll(/data-moderaty-event="([^"]*)" data-moderaty-placement="([^"]*)"/g)].map(([, name, placement]) => {
			expect(parseMarketingClick(name, placement)).not.toBeNull();
			return `${name} ${placement}`;
		});
		// PricingPlans holds the plan cards too, so other marks may sit beside its own.
		expect(marked).toEqual(expect.arrayContaining(expected));
	}
});
