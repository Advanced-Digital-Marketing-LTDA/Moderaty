import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import Page from './+page.svelte';
import { YOUTUBE_MONEY_CALCULATOR } from '$lib/tools/youtube-money-content';
import { PUBLIC_BLOG_ROUTE_IDS, PUBLIC_PAGES, llmsTxt } from '$lib/server/siteIndex';

vi.mock('$env/dynamic/private', () => ({ env: { APP_URL: 'https://preview.example' } }));

const data = { siteOrigin: 'https://preview.example', canonical: null, locale: 'en' as const };
const ESTIMATOR_PATH = '/tools/youtube-income-estimator/';

test('the retired estimator URL serves the calculator with its canonical on the calculator URL', () => {
	const { head, body } = render(Page, { props: { data } });
	expect(head).toContain(`<title>${YOUTUBE_MONEY_CALCULATOR.title} | Moderaty</title>`);
	expect(head).toContain(`<link rel="canonical" href="https://preview.example${YOUTUBE_MONEY_CALCULATOR.path}"`);
	expect(head).not.toContain(`https://preview.example${ESTIMATOR_PATH}`);
	expect(body).toContain('Long-form monthly views');
});

test('the retired estimator URL keeps working while the database is down, but is not listed', () => {
	expect(PUBLIC_BLOG_ROUTE_IDS).toContain(ESTIMATOR_PATH.slice(0, -1));
	expect(PUBLIC_PAGES).not.toContain(ESTIMATOR_PATH);
	expect(llmsTxt()).not.toContain(ESTIMATOR_PATH);
});
