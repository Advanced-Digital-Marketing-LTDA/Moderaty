import { writeFile } from 'node:fs/promises';
import fc from 'fast-check';
import type { Page } from '@playwright/test';
import { test, expect } from './support/fixture';
import { protectedHandle, protectedDisplayName, protectedAuthorId, controlAuthorId } from './support/youtube-fixtures.mjs';

const bareHandle = protectedHandle.slice(1);
/** The handle as an owner may type it: any casing, with or without the @, with spaces around it. */
const writtenArb = fc
	.tuple(fc.constantFrom('', ' ', '  '), fc.constantFrom('', '@'), fc.array(fc.boolean(), { minLength: bareHandle.length, maxLength: bareHandle.length }), fc.constantFrom('', ' '))
	.map(([before, at, upper, after]) => before + at + [...bareHandle].map((letter, index) => (upper[index] ? letter.toUpperCase() : letter)).join('') + after);
const removeButton = (page: Page) => page.getByRole('button', { name: `Remove protected handle ${bareHandle}`, exact: true });
async function addHandle(page: Page, written: string) {
	await page.getByRole('textbox', { name: 'Protected handle', exact: true }).fill(written);
	await page.getByRole('button', { name: 'Add handle', exact: true }).click();
	await expect(removeButton(page)).toBeVisible();
}

test('a UI-added protected handle survives reload and prevents a ban despite a different display name', async ({ app, page, context }, testInfo) => {
	test.setTimeout(900_000);
	const browserErrors: string[] = [];
	const unexpectedBrowserRequests: string[] = [];
	page.on('pageerror', error => browserErrors.push(error.message));
	await context.route('**/*', async route => {
		const url = new URL(route.request().url());
		if (url.origin === app.baseURL) await route.continue();
		else { unexpectedBrowserRequests.push(url.href); await route.abort('blockedbyclient'); }
	});
	await context.addCookies([{ name: 'moderaty_session', value: app.token, url: app.baseURL, httpOnly: true, sameSite: 'Lax' }]);
	await page.goto(`${app.baseURL}/channels/${app.channelId}/rules`);
	await page.waitForLoadState('networkidle');
	// Each way of writing the handle protects it and lasts; the last one stays for the run below.
	await fc.assert(
		fc.asyncProperty(writtenArb, async (written) => {
			if (await removeButton(page).count()) {
				await removeButton(page).click();
				await expect(removeButton(page)).toHaveCount(0);
			}
			await addHandle(page, written);
			await page.reload();
			await page.waitForLoadState('networkidle');
			await expect(removeButton(page)).toBeVisible();
			await expect(page.locator('code').getByText(protectedHandle, { exact: true })).toBeVisible();
		}),
		{ numRuns: 100 }
	);
	expect((await app.state()).handles[0]).not.toHaveProperty('resolvedChannelId');
	expect((await app.state()).handles).toEqual([expect.objectContaining({ channelId: app.channelId, handle: bareHandle })]);
	const screenshotPath = testInfo.outputPath('protected-handle-persisted.png');
	await page.screenshot({ path: screenshotPath, fullPage: true });
	await testInfo.attach('protected-handle-after-reload', { path: screenshotPath, contentType: 'image/png' });
	// The identities must never collapse into matching display-name fixtures.
	expect(protectedDisplayName).not.toBe(protectedHandle);
	expect(protectedAuthorId).not.toBe(controlAuthorId);

	const observed = await app.run();
	const evidencePath = testInfo.outputPath('moderation-evidence.json');
	await writeFile(evidencePath, JSON.stringify(observed, null, 2));
	await testInfo.attach('moderation-evidence', { path: evidencePath, contentType: 'application/json' });
	const banRequests = observed.requests.filter(request => {
		const url = new URL(request.url);
		return request.method === 'POST' && url.pathname === '/youtube/v3/comments/setModerationStatus' && url.searchParams.get('banAuthor') === 'true';
	});
	const bannedIds = banRequests.flatMap(request => (new URL(request.url).searchParams.get('id') ?? '').split(','));

	// Positive control FIRST: prove real rule matching, durable action staging,
	// enforcement and provider serialization ran, before testing an absence.
	expect(observed.comments.find(row => row.id === 'control-comment')).toMatchObject({ status: 'rejected', decidedBy: 'rule' });
	expect(observed.actions.find(row => row.commentId === 'control-comment')).toMatchObject({ action: 'ban', state: 'completed' });
	expect(observed.audits).toContainEqual(expect.objectContaining({ commentId: 'control-comment', action: 'ban', authorHandle:'unprotected_creator' }));
	expect(bannedIds).toContain('control-comment');
	expect(observed.result).toMatchObject({ fetched: 2, queued: 0, partial: false, skipped: false, dryRun: false });
	expect(observed.comments.every(row => row.authorName === null && row.authorChannelId === null)).toBe(true);
	expect(observed.blockedRequests).toEqual([]);
	expect(browserErrors).toEqual([]);
	expect(unexpectedBrowserRequests).toEqual([]);

	// Soft assertions retain every symptom of the same identity mismatch.
	expect.soft(observed.comments.find(row => row.id === 'protected-comment')).toMatchObject({ status: 'approved', decidedBy: 'allowlist' });
	expect.soft(observed.actions.filter(row => row.commentId === 'protected-comment')).toEqual([]);
	expect.soft(bannedIds).not.toContain('protected-comment');
	expect.soft(observed.audits).toContainEqual(expect.objectContaining({ commentId: 'protected-comment', action: 'approve', reason: 'protected handle', authorHandle: bareHandle }));
	expect.soft(observed.result.acted).toBe(1);
});

test('one customer\'s protection and pages never reach another customer', async ({ app, page, context }) => {
	test.setTimeout(900_000);
	const signIn = async (token: string) => {
		await context.clearCookies();
		await context.addCookies([{ name: 'moderaty_session', value: token, url: app.baseURL, httpOnly: true, sameSite: 'Lax' }]);
	};

	await signIn(app.token);
	await page.goto(`${app.baseURL}/channels/${app.channelId}/rules`);
	await page.waitForLoadState('networkidle');
	await addHandle(page, protectedHandle);

	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.boolean(), fc.constantFrom('', '/rules', '/log', '/queue'), async (second, ownChannel, section) => {
			await signIn(second ? app.otherToken : app.token);
			const channelId = second === ownChannel ? app.otherChannelId : app.channelId;
			const response = await page.goto(`${app.baseURL}/channels/${channelId}${section}`);
			// Another customer's page does not exist, whichever page of the channel is asked for.
			expect(response?.status()).toBe(ownChannel ? 200 : 404);
			if (section === '/rules') {
				const heading = page.getByRole('heading', { name: 'Protected handles', exact: true });
				await expect(heading).toHaveCount(ownChannel ? 1 : 0);
				if (ownChannel) await expect(heading).toBeVisible();
				await expect(removeButton(page)).toHaveCount(ownChannel && !second ? 1 : 0);
			}
		}),
		{ numRuns: 100 }
	);

	await app.run(app.otherChannelId);
	const observed = await app.run(app.channelId);
	const banned = observed.requests.filter(request => new URL(request.url).searchParams.get('banAuthor') === 'true')
		.flatMap(request => (new URL(request.url).searchParams.get('id') ?? '').split(','));
	// The same author is protected for the customer who listed them, and for nobody else.
	expect(banned).toContain('other-protected-comment');
	expect(banned).not.toContain('protected-comment');
	expect(observed.comments.find(row => row.id === 'other-protected-comment')).toMatchObject({ status: 'rejected', decidedBy: 'rule' });
	expect(observed.comments.find(row => row.id === 'protected-comment')).toMatchObject({ status: 'approved', decidedBy: 'allowlist' });
	expect(observed.handles.map(row => row.channelId)).toEqual([app.channelId]);
	expect(observed.blockedRequests).toEqual([]);
});
