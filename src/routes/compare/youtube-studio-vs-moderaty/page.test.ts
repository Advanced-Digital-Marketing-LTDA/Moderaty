import { render } from 'svelte/server';
import { expect, test } from 'vitest';
import Page from './+page.svelte';
import { visibleText } from '../../blogs/article-text';

const data = { siteOrigin: 'https://preview.example', canonical: null, locale: 'en' as const };
const text = () => visibleText(render(Page, { props: { data } }).body).replace(/\s+/g, ' ');

test('the dry-run claim states the newest-100-comments limit for unpaid hosted accounts', () => {
	expect(text()).toContain('an unpaid account gets one free dry run in total, which scores the newest 100 comments');
});
