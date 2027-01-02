// MD-109: a dry-run preview that reached back before the channel was connected says so, and offers
// Analyze history unless the deployment refuses it. MD-110: the layout load says whether it does.
import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test, vi } from 'vitest';
import { env as testEnv } from '$lib/server/testEnv';
import { TEST_OWNER, setupTestDb, testDb, wipeTables } from '$lib/server/testdb';
import { channels } from '$lib/server/db/schema';
import { historyMonthsForPreview, previewReachesBeforeConnect } from '$lib/dryRunPreview';
import { HISTORY_MONTH_PRESETS } from '$lib/historyWindow';
import { channel, pageData, past, role } from '../../../../../tests/support/channelData';
import { withoutHtmlComments } from '../../../blogs/article-text';

vi.mock('$env/dynamic/private', () => import('$lib/server/testEnv'));

import Page from './+page.svelte';
import { load } from './+layout.server';

const TABLES = ['moderation_actions', 'comments', 'audit_log', 'rules', 'channels'];
setupTestDb(TABLES);

test('the older-comments notice and its offer appear exactly when the preview reached before the connect time', () => {
	fc.assert(
		fc.property(
			channel,
			role,
			fc.constantFrom(...HISTORY_MONTH_PRESETS, 'all' as const),
			past,
			fc.boolean(),
			fc.boolean(),
			(generated, orgRole, months, boundary, dryRunDeployment, failed) => {
				const ch = { ...generated, active: 1 };
				const form = { ok: !failed, error: failed ? 'failed' : undefined, scope: 'dryRun', months, boundary, fetched: 4, acted: 1, queued: 1 };
				const body = withoutHtmlComments(render(Page, { props: { data: { ...pageData(ch, orgRole), dryRunDeployment }, form } as never }).body);

				const reached = !failed && previewReachesBeforeConnect(boundary, ch.connectedAt);
				expect(body.includes('data-testid="preview-before-connect"')).toBe(reached);
				const offer = /<form[^>]*data-testid="preview-analyze-history"[^>]*>([\s\S]*?)<\/form>/.exec(body);
				expect(offer !== null).toBe(reached && !dryRunDeployment);
				if (offer) {
					expect(offer[0]).toContain('action="?/analyzeHistory"');
					expect(offer[1]).toContain(`name="channelId" value="${ch.id}"`);
					const selected = [...offer[1].matchAll(/<option value="(\d+)"[^>]*\sselected/g)].map((match) => match[1]);
					expect(selected).toEqual([String(historyMonthsForPreview(months))]);
					expect(/<button[^>]*>([^<]*)<\/button>/.exec(offer[1])![1]).toContain(ch.title);
				}
			}
		),
		{ numRuns: 200 }
	);
});

test('the layout load passes the deployment’s dry-run flag through, with the connect time rather than the scan cursor', async () => {
	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.uniqueArray(past, { minLength: 2, maxLength: 2 }), async (dryRun, [connectedAt, cursor]) => {
			await wipeTables(TABLES);
			testEnv.DRY_RUN = String(dryRun);
			await testDb().db.insert(channels).values({ id: 'UC1', userId: TEST_OWNER.id, orgId: TEST_OWNER.orgId, title: 'Mine', refreshTokenEnc: 'enc', cursor, createdAt: connectedAt });

			const data = await load({ params: { id: 'UC1' }, locals: { user: TEST_OWNER }, url: new URL('https://moderaty.test/channels/UC1') } as never);

			expect(data.dryRunDeployment).toBe(dryRun);
			expect(data.ch.connectedAt).toBe(connectedAt);
			delete testEnv.DRY_RUN;
		}),
		{ numRuns: 100 }
	);
});
