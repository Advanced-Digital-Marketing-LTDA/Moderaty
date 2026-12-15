// MD-110: a DRY_RUN=true deployment shows a banner on the dashboard.

import { render } from 'svelte/server';
import { beforeEach, expect, test, vi } from 'vitest';
import { TEST_OWNER, setupTestDb, testDb } from '$lib/server/testdb';
import { channels } from '$lib/server/db/schema';

const mocks = vi.hoisted(() => ({ dryRun: false }));
vi.mock('$lib/server/dryRunDeployment', () => ({ isDryRunDeployment: () => mocks.dryRun }));

import Page from './+page.svelte';
import { load } from './+page.server';

setupTestDb(['moderation_actions', 'comments', 'audit_log', 'rules', 'channels']);

const BANNER = 'Dry-run deployment.';
const DATA = { chs: [], stats: [], bans: [], maintenance: false, orgRole: 'owner' };

beforeEach(() => {
	mocks.dryRun = false;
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

test.each([true, false])('the dashboard load passes the dry-run deployment flag through (%s)', async (dryRun) => {
	mocks.dryRun = dryRun;
	await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: 'org-1', title: 'Mine', refreshTokenEnc: 'enc' });
	const data = (await load({ locals: { user: TEST_OWNER } } as never)) as { dryRunDeployment?: boolean };
	expect(data.dryRunDeployment).toBe(dryRun);
});
