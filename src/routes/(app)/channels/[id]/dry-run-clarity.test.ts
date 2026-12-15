// MD-109 / MD-110: the dry-run preview says when it reached before the connect
// time (live runs never moderate those comments), and a DRY_RUN=true
// deployment shows a banner on every channel tab. SSR renders plus the layout
// load that feeds them.

import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { beforeEach, expect, test, vi } from 'vitest';
import { TEST_OWNER, setupTestDb, testDb } from '$lib/server/testdb';
import { channels } from '$lib/server/db/schema';

const mocks = vi.hoisted(() => ({
	env: { ...process.env } as Record<string, string | undefined>
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import Layout from './+layout.svelte';
import Page from './+page.svelte';
import { load } from './+layout.server';

setupTestDb(['moderation_actions', 'comments', 'audit_log', 'rules', 'channels']);

const CONNECTED_AT = '2026-12-01T12:00:00.000Z';
const BANNER = 'Dry-run deployment.';
const NOTICE = 'Older comments are never moderated unless you analyze history.';

const children = createRawSnippet(() => ({ render: () => '<p>CHILD_PAGE_CONTENT</p>' }));

const DATA = {
	ch: {
		id: 'UC1',
		title: 'My Channel',
		lastRunAt: null,
		lastRunStatus: 'success',
		lastRunError: null,
		lastSuccessAt: null,
		toneLevel: 1,
		protectLgbtqia: 0,
		protectWomen: 0,
		active: 1,
		scanning: false,
		moderationDryRunUsed: true,
		dryRunScanning: false,
		connectedAt: CONNECTED_AT,
		moderateRepliesSince: null,
		replySweepBoundary: null,
		replySweepLastAt: null,
		replySweepShortfall: null
	},
	pending: 0,
	banned: 0,
	tab: 'overview',
	maintenance: false,
	orgRole: 'owner',
	replyPause: null,
	dryRunDeployment: false
};

function previewForm(boundary: string, months: number | 'all' = 3) {
	return { ok: true, scope: 'dryRun', channelId: 'UC1', months, boundary, fetched: 4, acted: 1, queued: 1, dryRunUsed: true, dryRun: true };
}

const renderLayout = (data: unknown) => render(Layout, { props: { data, children } as never }).body;
// Collapse template line breaks so copy assertions read as the user sees them.
const renderPage = (data: unknown, form: unknown) =>
	render(Page, { props: { data, form } as never }).body.replace(/\s+/g, ' ');

function offerForm(body: string) {
	const start = body.lastIndexOf('<form', body.indexOf('data-testid="preview-analyze-history"'));
	return body.slice(start, body.indexOf('</form>', start));
}

// ── MD-110: DRY_RUN banner on the channel shell ─────────────────────────

test('the channel shell shows the dry-run deployment banner when DRY_RUN is true', () => {
	const body = renderLayout({ ...DATA, dryRunDeployment: true });
	expect(body).toContain(BANNER);
	expect(body).toContain('nothing on YouTube is hidden, deleted or banned');
	expect(body).toContain('CHILD_PAGE_CONTENT');
});

test('the channel shell has no dry-run banner on a live deployment', () => {
	expect(renderLayout(DATA)).not.toContain(BANNER);
});

// ── MD-109: preview notice and inline Analyze history ───────────────────

test('a preview reaching before the connect date says older comments are never moderated', () => {
	const body = renderPage(DATA, previewForm('2026-09-02T12:00:00.000Z'));
	expect(body).toContain('This was only a preview, so nothing on My Channel was changed.');
	expect(body).toContain(`since you connected the channel on ${new Date(CONNECTED_AT).toLocaleDateString()}`);
	expect(body).toContain(NOTICE);
	expect(body).toContain('data-testid="preview-analyze-history"');
	expect(body).toContain('Moderate older comments');
});

test('the inline offer posts to Analyze history with the preview window preselected', () => {
	const body = renderPage(DATA, previewForm('2025-12-01T12:00:00.000Z', 12));
	const offer = offerForm(body);
	expect(offer).toMatch(/action="\?\/analyzeHistory"/);
	expect(offer).toMatch(/<option value="12" selected/);
	expect(offer).not.toMatch(/<option value="3" selected/);
});

test('an all-time preview preselects the longest history window', () => {
	const body = renderPage(DATA, previewForm('1970-01-01T00:00:00.000Z', 'all'));
	const offer = offerForm(body);
	expect(offer).toMatch(/<option value="24" selected/);
});

test('a preview that starts after the connect date shows no older-comments notice', () => {
	const body = renderPage(DATA, previewForm('2026-12-02T00:00:00.000Z', 1));
	expect(body).toContain('Dry run preview');
	expect(body).not.toContain(NOTICE);
	expect(body).not.toContain('data-testid="preview-analyze-history"');
});

test('on a DRY_RUN deployment the notice stays but the Analyze history offer is hidden', () => {
	const body = renderPage({ ...DATA, dryRunDeployment: true }, previewForm('2026-09-02T12:00:00.000Z'));
	expect(body).toContain(NOTICE);
	expect(body).not.toContain('data-testid="preview-analyze-history"');
});

test('a failed preview shows no older-comments notice', () => {
	const body = renderPage(DATA, { scope: 'dryRun', channelId: 'UC1', error: 'The dry run failed.', boundary: '2026-09-02T12:00:00.000Z' });
	expect(body).not.toContain(NOTICE);
});

// ── layout load feeds both ───────────────────────────────────────────────

beforeEach(() => {
	mocks.env.DRY_RUN = 'false';
});

async function loadWithDryRun(value: string) {
	mocks.env.DRY_RUN = value;
	await testDb().db.insert(channels).values({
		id: 'UC1',
		userId: TEST_OWNER.id,
		orgId: 'org-1',
		title: 'Mine',
		refreshTokenEnc: 'enc',
		cursor: '2026-12-10T00:00:00.000Z',
		createdAt: CONNECTED_AT
	});
	return (await load({
		params: { id: 'UC1' },
		locals: { user: TEST_OWNER, dbDown: false },
		url: new URL('https://moderaty.test/channels/UC1')
	} as never)) as { ch: { connectedAt: string | null }; dryRunDeployment: boolean };
}

test.each([
	{ value: 'true', expected: true },
	{ value: 'false', expected: false },
	{ value: 'TRUE', expected: false }
])('the layout load flags a dry-run deployment only when DRY_RUN is exactly "true" ($value)', async ({ value, expected }) => {
	const data = await loadWithDryRun(value);
	expect(data.dryRunDeployment).toBe(expected);
});

test('the layout load sends the connect time, not the advancing scan cursor', async () => {
	const data = await loadWithDryRun('false');
	expect(data.ch.connectedAt).toBe(CONNECTED_AT);
});
