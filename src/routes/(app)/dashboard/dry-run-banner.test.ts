// MD-110: a DRY_RUN=true deployment shows a banner on the dashboard.

import { render } from 'svelte/server';
import { beforeEach, expect, test, vi } from 'vitest';
import { TEST_OWNER, setupTestDb, testDb } from '$lib/server/testdb';
import { channels } from '$lib/server/db/schema';

const mocks = vi.hoisted(() => ({
	env: { ...process.env } as Record<string, string | undefined>
}));
vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));

import Page from './+page.svelte';
import { load } from './+page.server';

setupTestDb(['moderation_actions', 'comments', 'audit_log', 'rules', 'channels']);

const BANNER = 'Dry-run deployment.';
const DATA = { chs: [], stats: [], bans: [], maintenance: false, orgRole: 'owner' };

beforeEach(() => {
	mocks.env.DRY_RUN = 'false';
});

test('the dashboard shows the dry-run deployment banner when DRY_RUN is true', () => {
	const body = render(Page, { props: { data: { ...DATA, dryRunDeployment: true } } as never }).body;
	expect(body).toContain(BANNER);
	expect(body).toContain('Set <code>DRY_RUN=false</code> to moderate.');
});

test('the dashboard has no dry-run banner on a live deployment', () => {
	const body = render(Page, { props: { data: { ...DATA, dryRunDeployment: false } } as never }).body;
	expect(body).not.toContain(BANNER);
});

test.each([
	{ value: 'true', expected: true },
	{ value: 'false', expected: false },
	{ value: '1', expected: false }
])('the dashboard load flags a dry-run deployment only when DRY_RUN is exactly "true" ($value)', async ({ value, expected }) => {
	mocks.env.DRY_RUN = value;
	await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: 'org-1', title: 'Mine', refreshTokenEnc: 'enc' });
	const data = (await load({ locals: { user: TEST_OWNER } } as never)) as { dryRunDeployment?: boolean };
	expect(data.dryRunDeployment).toBe(expected);
});
