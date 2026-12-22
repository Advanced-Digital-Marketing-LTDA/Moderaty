<script lang="ts">
	import { runFailureAction } from '$lib/runHealth';
	import { enhance } from '$app/forms';
	import { autoRefresh } from '$lib/auto-refresh.svelte';
	import { armIntentRelease } from '$lib/intentRelease';
	import SensitivitySwitch from '$lib/SensitivitySwitch.svelte';
	import { replyCheckShortfall, replyCheckStatus } from '$lib/replyCheckStatus';
	import { relativeTime } from '$lib/relative-time';
	import { historyMonthsForPreview, previewReachesBeforeConnect } from '$lib/dryRunPreview';
	import { HISTORY_MONTH_PRESETS } from '$lib/historyWindow';

	let { data, form } = $props();

	// Counts change with every cron run; revalidate like the queue and log pages.
	autoRefresh();

	const ch = $derived(data.ch);
	// Read at render time from the same row the owner's checkbox mirrors.
	const replyState = $derived(replyCheckStatus(ch, new Date().toISOString(), data.replyPause));
	const replyShortfall = $derived(replyCheckShortfall(ch));
	const dryRunForm = $derived(form as { scope?: string; attempted?: boolean; dryRunUsed?: boolean } | null | undefined);
	const moderationPreviewUsed = $derived(
		ch.moderationDryRunUsed ||
			(dryRunForm?.scope === 'dryRun' && (dryRunForm.attempted === true || dryRunForm.dryRunUsed === true))
	);

	// True while the dry-run preview is in flight; the button is disabled
	// while it runs (the action's lease claim also 409s a server-side race).
	let dryRunPending = $state(false);

	// Strict-protection toggles submit on change. While a save is in flight
	// (or queued behind one, or awaiting the server row's echo) the local
	// intent owns the boxes — enhance's default success reset, a mid-save
	// autoRefresh invalidation, or a superseded update() landing pre-commit
	// data would otherwise snap a just-ticked box back to the pre-save state.
	// And since setProtections writes BOTH columns from field presence/absence,
	// a submit serialized in such a window silently clears the other flag:
	// the two could never be on at once. One submit at a time; a mid-flight
	// change re-fires on settle carrying the latest state of both.
	let protectionsForm: HTMLFormElement | undefined = $state();
	let protectLgbtqia = $state<boolean | null>(null);
	let protectWomen = $state<boolean | null>(null);
	let protectionsSaving = $state(false);
	let protectionsQueued = $state(false);
	// Cancel for the bounded-release timer armed when a settle leaves an
	// override unechoed — a concurrent write can mean no echo ever lands, and
	// an unbounded mask would hide every 15s autoRefresh forever and let a
	// later whole-row submit rewrite the stale value (codex, PR #147).
	let protectionsRelease: (() => void) | undefined;
	const lgbtqiaChecked = $derived(protectLgbtqia ?? ch.protectLgbtqia === 1);
	const womenChecked = $derived(protectWomen ?? ch.protectWomen === 1);

	// Each override hands back to the server row only once the row echoes it.
	// update() can resolve on a superseded invalidation (a racing tone save,
	// or the 15s autoRefresh) while pre-commit data still shows — clearing on
	// settle alone would revert the box and poison the next submit's
	// whole-row payload. Failures revert in the settle handler (MOD-10).
	$effect(() => {
		// No release while a save is in flight or queued: toggling back to the
		// still-showing pre-commit value satisfies the equality mid-flight,
		// and the first save's landing would then display — and the queued
		// re-fire serialize — the committed value, persisting the opposite of
		// the user's final choice (codex+coderabbit, PR #147).
		if (protectionsSaving || protectionsQueued) return;
		if (protectLgbtqia !== null && (ch.protectLgbtqia === 1) === protectLgbtqia) protectLgbtqia = null;
		if (protectWomen !== null && (ch.protectWomen === 1) === protectWomen) protectWomen = null;
		if (protectLgbtqia === null && protectWomen === null) {
			protectionsRelease?.();
			protectionsRelease = undefined;
		}
	});

	// /channels/A → /channels/B is a param-only navigation — SvelteKit reuses
	// this component, so without a reset, A's overrides render on B's boxes
	// and a queued settle-refire serializes them into B's row (cubic,
	// PR #147). The switch remounts through {#key ch.id} for the same reason.
	let lastChannelId: string | undefined;
	$effect(() => {
		if (lastChannelId !== undefined && ch.id !== lastChannelId) {
			protectLgbtqia = null;
			protectWomen = null;
			protectionsQueued = false;
			protectionsRelease?.();
			protectionsRelease = undefined;
		}
		lastChannelId = ch.id;
	});
	$effect(() => () => protectionsRelease?.());

	function protectionChanged(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		if (input.name === 'protectLgbtqia') protectLgbtqia = input.checked;
		else protectWomen = input.checked;
		// New intent owns the mask — a release armed by the previous save's
		// settle must never drop it mid-flight.
		protectionsRelease?.();
		protectionsRelease = undefined;
		if (protectionsSaving) {
			protectionsQueued = true;
			// The re-fire serializes the live boxes — freeze the untouched one
			// to its displayed intent too, or a stale pre-commit landing before
			// the refire would write its outdated value into the other column
			// (setProtections writes the whole row from field presence)
			// (codeant, PR #147).
			protectLgbtqia ??= lgbtqiaChecked;
			protectWomen ??= womenChecked;
		} else {
			protectionsForm?.requestSubmit();
		}
	}
</script>

<svelte:head>
	<title>Moderaty — {ch.title}</title>
</svelte:head>

{#if ch.active === 0}
	<p class="paused-banner" role="status">
		Moderation is paused for {ch.title} — checks stop and new comments go unchecked.
		Nothing is deleted and the connection stays live; resume any time.
	</p>
{/if}
{#snippet previewLimit()}<p class="preview-limit" role="note">
	1 free moderation dry run per channel — used when the run starts, even if it fails. No credits are charged.
</p>{/snippet}
<!-- Pause leads on narrow screens and heads the right column on wide ones. Its button is
	placed once per layout, with only one shown, so Tab follows what is on screen. Both submit this form. -->
<form id="pause-form" class="pause-form" method="POST" action="?/setPaused" use:enhance>
	<input type="hidden" name="channelId" value={ch.id} />
	<input type="hidden" name="paused" value={ch.active === 0 ? 'false' : 'true'} />
</form>
{#snippet pauseControl()}
	<button class="btn secondary small" type="submit" form="pause-form">
		{ch.active === 0 ? `Resume moderation on ${ch.title}` : `Pause moderation on ${ch.title}`}
	</button>
	{#if form?.scope === 'pause' && form?.error}
		<p class="error-box" role="alert">{form.error}</p>
	{/if}
{/snippet}
<div class="overview">
<div class="ov-side ov-pause stacked">{@render pauseControl()}</div>
<div class="ov-main">
{#key ch.id}
	<SensitivitySwitch channelId={ch.id} channelTitle={ch.title} level={ch.toneLevel ?? 1} />
{/key}
<form
	class="protections"
	method="POST"
	action="?/setProtections"
	bind:this={protectionsForm}
	use:enhance={() => {
		protectionsSaving = true;
		return async ({ result, update }) => {
			// reset:false — a success reset would restore defaultChecked (the
			// pre-save render), snapping the just-ticked box back to unchecked.
			await update({ reset: false });
			protectionsSaving = false;
			if (protectionsQueued) {
				// A mid-flight change was never submitted — re-fire carrying the
				// latest state of both boxes (the action writes the whole row).
				protectionsQueued = false;
				protectionsForm?.requestSubmit();
			} else if (result.type !== 'success') {
				// Failed save — the row never moved; revert to it (the error box
				// renders form.error). Clean successes release through the echo
				// effect once the landed server row confirms the intent.
				protectLgbtqia = null;
				protectWomen = null;
			} else if (protectLgbtqia !== null || protectWomen !== null) {
				// Committed but unechoed: usually just a superseded pre-commit
				// load, but another writer overwriting the value means no echo
				// ever lands — bound the mask so the server row rules again
				// instead of masking every refresh behind stale intent (codex,
				// PR #147). A queued submit's own settle re-arms if needed.
				protectionsRelease?.();
				protectionsRelease = armIntentRelease(() => {
					protectLgbtqia = null;
					protectWomen = null;
				});
			}
		};
	}}
>
	<input type="hidden" name="channelId" value={ch.id} />
	<span class="sensitivity-title">Strict protection</span>
	<label class="protection-toggle" for="protect-lgbtqia-{ch.id}">
		<input
			id="protect-lgbtqia-{ch.id}"
			type="checkbox"
			name="protectLgbtqia"
			checked={lgbtqiaChecked}
			onchange={protectionChanged}
		/>
		Harassment targeting LGBTQIA+ people
	</label>
	<label class="protection-toggle" for="protect-women-{ch.id}">
		<input
			id="protect-women-{ch.id}"
			type="checkbox"
			name="protectWomen"
			checked={womenChecked}
			onchange={protectionChanged}
		/>
		Harassment targeting women
	</label>
	<p class="muted" style="margin:6px 0 0">
		Heightened AI scrutiny for these comments, at any sensitivity level.
	</p>
</form>
{#if form?.scope === 'protections' && form?.error}
	<p class="error-box" role="alert">{form.error}</p>
{/if}
<section class="protections reply-moderation" aria-labelledby="reply-moderation-title">
	<h2 id="reply-moderation-title" class="sensitivity-title">Reply moderation</h2>
	<p class="muted">
		When on, Moderaty checks replies posted after you turn this on, in threads whose top-level comment was posted in the last 3 days, about once an hour. Each check covers at most 100 new replies. Each reply is scored on its own text, without the comment it answers, and each AI-scored reply uses one credit, like a comment. Your own replies are never checked. History scans, dry runs and the feedback digest leave replies out.
	</p>
	<p
		class="reply-status"
		role="status"
		data-state={replyState}
		data-shortfall={replyShortfall > 0 ? replyShortfall : undefined}
	>
		{#if replyState === 'off'}
			Reply moderation is off. Replies on this channel are not checked.
		{:else if replyState === 'first-check-pending'}
			First check pending. It runs on a later run, at least an hour after you turn this on.
		{:else if replyState === 'in-progress'}
			Checking replies now. Busy threads can take several runs.
		{:else if replyState === 'stale'}
			The last check stalled before it finished. It restarts on a later run.
		{:else if replyState === 'paused-quota-today'}
			YouTube refused a reply check for quota today, so reply checks wait until midnight Pacific time.
		{:else if replyState === 'last-check' && ch.replySweepLastAt}
			Last check {relativeTime(ch.replySweepLastAt)}.
		{:else}
			Reply check status is unavailable for this channel.
		{/if}
		{#if replyShortfall > 0}
			{replyShortfall} {replyShortfall === 1 ? 'reply' : 'replies'} in busy threads could not be checked in the last pass.
		{/if}
	</p>
	{#if data.orgRole === 'owner'}
		<form method="POST" action="?/setModerateReplies">
			<label class="protection-toggle" for="moderate-replies-{ch.id}">
				<input id="moderate-replies-{ch.id}" type="checkbox" name="enabled" value="true" checked={replyState !== 'off'} />
				Check replies on {ch.title}
			</label>
			<!-- Sent when the box is unticked. It must follow the checkbox: the action reads the first value. -->
			<input type="hidden" name="enabled" value="false" />
			<button class="btn secondary small" type="submit" aria-label="Save reply moderation setting for {ch.title}">Save reply setting</button>
		</form>
	{/if}
	{#if form?.scope === 'replies' && form?.error}
		<p class="error-box" role="alert">{form.error}</p>
	{/if}
</section>
</div>
<div class="ov-side ov-pause beside">{@render pauseControl()}</div>
<div class="ov-side ov-scans">
{#if ch.active !== 0}
	<!-- Scan controls are meaningless while paused: the cron claim is gated
		on active=1 and runChannel short-circuits inactive channels, so the
		buttons would "succeed" while doing nothing (codex, PR #142). -->
	<form method="POST" action="?/analyzeHistory" class="history-form">
		<input type="hidden" name="channelId" value={ch.id} />
		<label for="history-months-{ch.id}">Analyze history</label>
		<select id="history-months-{ch.id}" name="months" aria-label="How far back to analyze comments on {ch.title}">
			<option value="1">last month</option>
			<option value="3" selected>last 3 months</option>
			<option value="6">last 6 months</option>
			<option value="12">last 12 months</option>
			<option value="24">last 24 months</option>
		</select>
		<button class="btn secondary small" type="submit">Analyze history on {ch.title}</button>
	</form>
	{#if form?.scope === 'history'}
		{#if form?.error}
			<p class="error-box" role="alert">
				{form.error}
				{#if 'historyAccess' in form && form.historyAccess === 'purchase'}
					<a href="/usage">View plans and credits</a>
				{:else if 'historyAccess' in form && form.historyAccess === 'key'}
					<a href="/org">OpenAI key setup on the Team page</a>
				{/if}
			</p>
		{:else if form?.ok}
			<p class="muted" role="status">
				History scan started — working back {form.months === 1 ? '1 month' : `${form.months} months`} in the background. New comments keep flowing into the review queue as it goes.
			</p>
		{/if}
	{/if}
	{#if ch.scanning}
		<p class="muted" role="status">
			History scan in progress — working through the backlog; new comments still flow into the review queue. This runs in the background: refreshing or leaving this page won't stop it.
		</p>
	{/if}
	{#if moderationPreviewUsed}
		<button class="btn secondary small" type="button" disabled aria-label="Run a dry-run preview on {ch.title}">
			Moderation preview already used
		</button>
	{:else}
		<form
			method="POST"
			action="?/dryRun"
			class="history-form"
			use:enhance={() => {
				dryRunPending = true;
				return async ({ update }) => {
					await update();
					dryRunPending = false;
				};
			}}
		>
			<input type="hidden" name="channelId" value={ch.id} />
			<label for="dryrun-months-{ch.id}">Dry run</label>
			<select id="dryrun-months-{ch.id}" name="months" aria-label="How far back the dry run covers on {ch.title}">
				<option value="1">last month</option>
				<option value="3" selected>last 3 months</option>
				<option value="6">last 6 months</option>
				<option value="12">last 12 months</option>
				<option value="24">last 24 months</option>
				<option value="all">all time</option>
			</select>
			<button
				class="btn secondary small"
				type="submit"
				disabled={dryRunPending}
				aria-label="Run a dry-run preview on {ch.title}"
			>
				{dryRunPending ? 'Running dry run…' : 'Dry run'}
			</button>
		</form>
	{/if}
	{#if form?.scope === 'dryRun'}
		{#if form?.error}
			<p class="error-box" role="alert">{form.error}</p>
		{:else if form?.skipped}
			<p class="muted" role="status">Dry run preview: nothing new to preview right now.</p>
		{:else if form?.ok}
			{#if form.handleLookupError}<p class="error-box" role="alert">{runFailureAction('handles')}</p>{/if}
			<p class="muted" role="status">
				Dry run preview ({form.months === 'all' ? 'all time' : form.months === 1 ? 'last month' : `last ${form.months} months`}): {form.fetched} comment{form.fetched === 1 ? '' : 's'} scanned —
				{form.acted} would be acted on, {form.queued} would go to the review queue.
				{#if form.partial}Partial — the 20 s preview limit was hit; see the audit log for what completed. {/if}
				{#if form.background}The remaining pages in this window will continue in the background. {/if}
				{#if form.capped}This free preview scored the newest 100 comments. Buy credits or subscribe on the Usage page to preview the full window. {/if}
				<a href="/channels/{ch.id}/log">See the audit log</a>.
			</p>
			{#if form.months !== undefined && ch.connectedAt && previewReachesBeforeConnect(form.boundary, ch.connectedAt)}
				{@const historyMonths = historyMonthsForPreview(form.months)}
				<!-- MD-109: live runs only fetch comments newer than the connect time,
					so previewed comments older than it are never moderated on their own. -->
				<p class="muted preview-scope" role="status" data-testid="preview-before-connect">
					This was only a preview, so nothing on {ch.title} was changed. Live moderation covers comments posted
					since you connected the channel on {new Date(ch.connectedAt).toLocaleDateString()}.
					{#if data.dryRunDeployment}Older comments are never moderated.{:else}Older comments are never moderated unless you analyze history.{/if}
				</p>
				{#if !data.dryRunDeployment}
					<!-- Analyze history is refused under DRY_RUN=true, so the offer is hidden there. -->
					<form method="POST" action="?/analyzeHistory" class="history-form" data-testid="preview-analyze-history">
						<input type="hidden" name="channelId" value={ch.id} />
						<label for="preview-history-months-{ch.id}">Moderate older comments</label>
						<select id="preview-history-months-{ch.id}" name="months" aria-label="How far back to moderate older comments on {ch.title}">
							{#each HISTORY_MONTH_PRESETS as option (option)}
								<option value={String(option)} selected={option === historyMonths}>
									{option === 1 ? 'last month' : `last ${option} months`}
								</option>
							{/each}
						</select>
						<button class="btn secondary small" type="submit">Analyze history on {ch.title}</button>
					</form>
				{/if}
			{/if}
		{/if}
	{/if}
{/if}
{#if ch.dryRunScanning}
	<!-- Status, not a control: the drain state survives a pause, so this must
		render outside the active-only block or the paused arm is dead code
		(cubic). -->
	<p class="muted" role="status">
		{ch.active === 0
			? 'The saved preview window is paused with this channel and will continue when moderation resumes.'
			: 'The moderation dry-run preview is continuing through the selected window in the background; the remaining pages drain automatically.'}
	</p>
{/if}
{@render previewLimit()}
</div>
</div>
{#if data.orgRole === 'owner' || data.orgRole === 'admin'}
	<details class="channel-disconnect">
		<summary>Danger zone — disconnect channel</summary>
		<p class="muted">
			Disconnecting asks Google to revoke Moderaty's access to {ch.title} and immediately
			erases the channel with all its rules, comments, and moderation history — there is no
			restore. You can reconnect the channel afterwards, which starts it fresh.
		</p>
		{#if form?.scope === 'disconnect' && form?.error}
			<p class="error-box" role="alert">{form.error}</p>
		{/if}
		<form method="POST" action="?/disconnectChannel" use:enhance>
			<input type="hidden" name="channelId" value={ch.id} />
			<label class="confirm-delete" for="confirm-disconnect-{ch.id}">
				<input id="confirm-disconnect-{ch.id}" type="checkbox" name="confirm" />
				I understand — disconnect {ch.title} and erase its data
			</label>
			<button class="btn danger small" type="submit">Disconnect channel {ch.title}</button>
		</form>
	</details>
{/if}

<style>
	/* Settings on the left; pause, history and dry run on the right. */
	.overview {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 320px;
		grid-template-areas: 'main pause' 'main scans';
		grid-template-rows: auto 1fr;
		gap: 24px 40px;
		align-items: start;
	}
	.ov-main {
		grid-area: main;
		display: grid;
		gap: 24px;
	}
	.ov-pause {
		grid-area: pause;
	}
	.ov-pause.stacked {
		display: none;
	}
	.ov-scans {
		grid-area: scans;
	}
	.ov-side .btn {
		width: 100%;
		white-space: normal;
	}
	.pause-form {
		margin: 0;
	}
	.history-form {
		display: grid;
		gap: 8px;
		margin: 0 0 24px;
	}
	.history-form label {
		font-size: 14px;
		font-weight: 600;
	}
	.preview-limit {
		margin: 12px 0 0;
		font-size: 13px;
		line-height: 1.5;
		color: var(--text-2);
	}
	.paused-banner {
		margin: 0 0 24px;
		padding: 12px 16px;
		border: 1px solid var(--amber);
		border-radius: var(--radius-sm);
		font-size: 14px;
	}
	.protections {
		padding: 24px;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
	}
	.sensitivity-title {
		display: block;
		margin: 0 0 12px;
		font-size: 16px;
		font-weight: 600;
	}
	.protection-toggle,
	.confirm-delete {
		display: flex;
		gap: 12px;
		align-items: flex-start;
		font-size: 14px;
	}
	.protection-toggle {
		margin: 8px 0;
	}
	.confirm-delete {
		margin: 12px 0;
	}
	.protection-toggle input,
	.confirm-delete input {
		flex-shrink: 0;
		margin-top: 2px;
	}
	.channel-disconnect {
		margin-top: 40px;
		padding-top: 20px;
		border-top: 1px solid var(--line);
	}
	.channel-disconnect summary {
		cursor: pointer;
		font-size: 14px;
		font-weight: 600;
		color: var(--danger);
	}
	@media (max-width: 1020px) {
		.overview {
			grid-template-columns: minmax(0, 1fr);
			grid-template-areas: 'pause' 'main' 'scans';
			grid-template-rows: auto;
		}
		.ov-pause.stacked {
			display: block;
		}
		.ov-pause.beside {
			display: none;
		}
	}
</style>
