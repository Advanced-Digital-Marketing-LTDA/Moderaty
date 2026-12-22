<!-- Dashboard: aggregate door-status header + channel ledger (redesign
	 spec §7 Phase 2). All counters are computed client-side from the
	 existing load payload (data.stats / data.bans — spec §6.3, no backend
	 change). The per-channel controls live on the channel detail page;
	 ledger rows navigate there. -->

<script lang="ts">
	import { goto } from '$app/navigation';
	import DryRunDeploymentBanner from '$lib/DryRunDeploymentBanner.svelte';
	import CommentPile from '$lib/CommentPile.svelte';
	import EmptyState from '$lib/EmptyState.svelte';
	import Ticker from '$lib/Ticker.svelte';
	import { autoRefresh } from '$lib/auto-refresh.svelte';
	import { relativeTime } from '$lib/relative-time';
	import { runFailureAction } from '$lib/runHealth';
	import { TONE_LEVEL_OMNI_AND_TONE } from '$lib/toneLevels';

	let { data } = $props();

	// Counts change with every cron run; revalidate like the queue and log pages.
	autoRefresh();

	function count(channelId: string, status: string): number {
		const row = data.stats.find((s: any) => s.channelId === channelId && s.status === status);
		return row ? row.n : 0;
	}

	// Aggregate door-status counters: plain sums across every channel (§6.3).
	function sum(status: string): number {
		return data.stats.reduce(
			(total: number, s: any) => total + (s.status === status ? s.n : 0),
			0
		);
	}
	const pendingSum = $derived(sum('pending'));
	const rejectedSum = $derived(sum('rejected'));
	const approvedSum = $derived(sum('approved'));
	const bannedSum = $derived(
		data.bans.reduce((total: number, b: any) => total + b.n, 0)
	);

	// Run-health summary: only channels whose last check actually succeeded
	// count as protected — never-run and failed channels are called out
	// instead of being swept into the headline claim (MOD-8).
	const pausedCount = $derived(data.chs.filter((ch: any) => ch.active === 0).length);
	const protectedCount = $derived(
		data.chs.filter((ch: any) => ch.active !== 0 && ch.lastRunStatus === 'success').length
	);
	const failedCount = $derived(
		data.chs.filter((ch: any) => ch.active !== 0 && ch.lastRunStatus === 'failed').length
	);
	const uncheckedCount = $derived(data.chs.length - protectedCount - failedCount - pausedCount);
	const healthSubline = $derived.by(() => {
		if (failedCount + uncheckedCount + pausedCount === 0)
			return `${data.chs.length} channels protected. Queue's clear. Zero main character behavior detected.`;
		const parts: string[] = [];
		if (failedCount > 0) parts.push(`${failedCount} failed the last check`);
		if (pausedCount > 0) parts.push(`${pausedCount} paused`);
		if (uncheckedCount > 0) parts.push(`${uncheckedCount} waiting for a first check`);
		return `${protectedCount} of ${data.chs.length} channels protected — ${parts.join(', ')}.`;
	});

	// Safe actionable copy per persisted failure category lives in
	// $lib/runHealth — shared with the channel header so identical states
	// read identically on both surfaces.
	const failureAction = runFailureAction;

	function openChannel(channelId: string) {
		goto(`/channels/${channelId}`);
	}

	function onRowKeydown(event: KeyboardEvent, channelId: string) {
		if (event.key === 'Enter') openChannel(channelId);
	}
</script>

<svelte:head>
	<title>Moderaty — Dashboard</title>
</svelte:head>

{#if data.maintenance}
	<!-- The layout's overlay only triggers on LAYOUT data; when the layout was
		healthy but a dashboard query failed mid-load, the page must render its own
		state instead of an empty shell with destructive controls (I12). -->
	<div class="error-box" role="alert">
		<strong>Maintenance</strong> — Moderaty is temporarily unable to reach its database.
		Nothing on this page will work right now; try again in a minute.
	</div>
{:else}
{#if 'dryRunDeployment' in data && data.dryRunDeployment}
	<DryRunDeploymentBanner />
{/if}
<section class="door-status" aria-labelledby="door-status-label">
	<div class="door-copy">
	<span class="caps-label" id="door-status-label">Vibe check</span>
	{#if pendingSum > 0}
		<h1 class="door-headline">{pendingSum} comments acting sus.</h1>
		<p class="door-subline">
			{pendingSum} comments are waiting for a decision. The pile isn't going to sort itself.
		</p>
	{:else}
		<h1 class="door-headline">All clear. Nobody's being weird for once.</h1>
		<p class="door-subline">
			{healthSubline}
		</p>
	{/if}
	<div class="door-stats">
		<div class="stat">
			<span class="stat-value" class:accent={pendingSum > 0}><Ticker value={pendingSum} /></span>
			<span class="caps-label">Pending</span>
		</div>
		<div class="stat">
			<span class="stat-value"><Ticker value={rejectedSum} /></span>
			<span class="caps-label">Rejected</span>
		</div>
		<div class="stat">
			<span class="stat-value ok"><Ticker value={approvedSum} /></span>
			<span class="caps-label">Approved</span>
		</div>
		<div class="stat">
			<span class="stat-value accent"><Ticker value={bannedSum} /></span>
			<span class="caps-label">Told to touch grass</span>
		</div>
	</div>
	</div>
	{#if data.chs.length > 0}<div class="door-pile"><CommentPile count={pendingSum} /></div>{/if}
</section>

<section class="ledger" aria-labelledby="ledger-label">
	<div class="ledger-head">
		<h2 id="ledger-label">Channels</h2>
		<span class="caps-label">{data.chs.length} connected</span>
	</div>
	{#if data.chs.length === 0}
		<EmptyState
			title="No channels connected"
			hint="Connect your YouTube channels and start handing out Ls."
		/>
	{:else}
		<table class="ledger-table">
			<thead>
				<tr>
					<th>Channel</th>
					<th>Status</th>
					<th class="num">Pending</th>
					<th class="num col-held">Held</th>
					<th class="num col-rejected">Rejected</th>
					<th class="num col-deleted">Deleted</th>
					<th class="num col-approved">Approved</th>
					<th class="col-sensitivity">Sensitivity</th>
					<th class="col-last">Last checked</th>
				</tr>
			</thead>
			<tbody>
				{#each data.chs as ch (ch.id)}
					{@const pending = count(ch.id, 'pending')}
					{@const strict = ch.toneLevel === TONE_LEVEL_OMNI_AND_TONE}
					<!-- The row itself is a keyboard-focusable link (Enter navigates);
						the name cell keeps a real anchor for href semantics. -->
					<tr
						class="ledger-row"
						role="link"
						tabindex="0"
						aria-label="Open {ch.title}"
						onclick={() => openChannel(ch.id)}
						onkeydown={(event) => onRowKeydown(event, ch.id)}
					>
						<td>
							<a class="channel-name" href="/channels/{ch.id}">{ch.title}</a>
							<span class="mono channel-id col-id">ID: {ch.id}</span>
						</td>
						<td>
							{#if ch.active === 0}
								<span class="caps-label unchecked-label">Paused</span>
								<span class="status-sub">moderation paused — resume on the channel page</span>
							{:else if ch.lastRunStatus === 'failed'}
								<span class="caps-label failed-label">Check failed</span>
								<span class="status-sub">{failureAction(ch.lastRunError)}</span>
								<span class="status-sub">last success {ch.lastSuccessAt ? relativeTime(ch.lastSuccessAt) : 'never'}</span>
							{:else if ch.lastRunStatus === 'success'}
								<span class="caps-label protected-label">Protected</span>
							{:else}
								<span class="caps-label unchecked-label">Not checked yet</span>
							{/if}
							{#if pending > 0}
								<a
									class="status-sub pending-link"
									href="/channels/{ch.id}/queue"
									onclick={(event) => event.stopPropagation()}
								>
									{pending} comment{pending === 1 ? '' : 's'} waiting for review
								</a>
							{:else if ch.active !== 0 && ch.lastRunStatus !== 'failed'}
								<span class="status-sub">queue is clear</span>
							{/if}
						</td>
						<td class="mono num">{pending}</td>
						<td class="mono num col-held">{count(ch.id, 'held')}</td>
						<td class="mono num col-rejected">{count(ch.id, 'rejected')}</td>
						<td class="mono num col-deleted">{count(ch.id, 'deleted')}</td>
						<td class="mono num col-approved">{count(ch.id, 'approved')}</td>
						<td class="col-sensitivity">
							<img class="fighter" src={strict ? '/ackchyually.gif' : '/edge-lord.jpg'} alt="" width="32" height="32" />
							<span class="caps-label mini-label">{strict ? 'Ackchyually' : 'Edge Lord'}</span>
						</td>
						<td class="mono col-last">
							{ch.lastRunAt ? relativeTime(ch.lastRunAt) : 'never'}
						</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}
</section>

<div class="connect-block">
	<a class="btn" href="/api/auth/google">Connect YouTube channel</a>
	<p class="connect-helper">Google sign-in required. Access is revocable anytime.</p>
</div>

<p class="muted privacy-note">
	We've clarified what we retain after account deletion — see the <a href="/privacy">Privacy Policy</a>.
</p>
{/if}

<style>
	.door-status {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(280px, 400px);
		align-items: end;
		gap: 48px;
		margin-bottom: 56px;
	}
	.door-headline {
		font-size: 48px;
		font-weight: 600;
		line-height: 1.04;
		letter-spacing: -0.02em;
		text-wrap: balance;
		margin: 12px 0 12px;
	}
	.door-subline {
		margin: 0 0 32px;
		max-width: 64ch;
		color: var(--text-2);
	}
	.door-stats {
		display: flex;
		gap: 40px;
	}
	.stat {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.stat-value {
		font-size: 24px;
		font-weight: 500;
		line-height: 1.2;
	}
	.stat-value.accent {
		color: var(--text);
	}
	.stat:first-child .stat-value.accent {
		color: var(--amber);
	}

	.ledger-head {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		margin-bottom: 12px;
	}
	.ledger-head h2 {
		margin: 0;
	}
	.ledger-table {
		border-collapse: separate;
		border-spacing: 0;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		overflow: hidden;
	}
	.ledger-table th {
		padding: 12px 12px;
		font-weight: 400;
		white-space: nowrap;
	}
	.ledger-table td {
		padding: 16px 12px;
		vertical-align: middle;
	}
	.ledger-table :is(th, td):first-child {
		padding-left: 20px;
	}
	.ledger-table :is(th, td):last-child {
		padding-right: 20px;
	}
	.ledger-row {
		cursor: pointer;
		transition: background-color 150ms var(--ease-out);
	}
	.ledger-row:hover {
		background: var(--surface-2);
	}
	.ledger-row:focus-visible {
		outline-offset: -2px;
	}
	.channel-name {
		display: block;
		font-size: 15px;
		font-weight: 600;
		color: var(--text);
		text-decoration: none;
	}
	.channel-id {
		display: block;
		max-width: 200px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: 12px;
		color: var(--text-3);
	}
	.protected-label,
	.failed-label,
	.unchecked-label {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-size: 14px;
		color: var(--text);
	}
	.protected-label::before,
	.failed-label::before,
	.unchecked-label::before {
		content: '';
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--text-3);
	}
	.protected-label::before {
		background: var(--ok);
	}
	.failed-label::before {
		background: var(--accent);
	}
	.failed-label {
		color: var(--accent);
	}
	.status-sub {
		display: block;
		font-size: 13px;
		color: var(--text-2);
	}
	.pending-link {
		color: var(--amber);
		text-underline-offset: 3px;
	}
	.num {
		text-align: right;
	}
	.col-sensitivity {
		white-space: nowrap;
	}
	.fighter {
		vertical-align: middle;
		margin-right: 8px;
		border-radius: 6px;
		object-fit: cover;
		object-position: top;
	}
	td.col-last {
		font-size: 13px;
		color: var(--text-2);
		white-space: nowrap;
	}

	.connect-block {
		display: flex;
		align-items: center;
		gap: 16px;
		flex-wrap: wrap;
		margin: 20px 0 12px;
	}
	.connect-helper {
		margin: 0;
		font-size: 14px;
		color: var(--text-2);
	}
	.privacy-note {
		font-size: 13px;
	}

	@media (max-width: 1160px) {
		.col-held,
		.col-deleted,
		.col-id {
			display: none;
		}
	}
	@media (max-width: 860px) {
		.door-status {
			grid-template-columns: minmax(0, 1fr);
			gap: 24px;
			margin-bottom: 40px;
		}
		.door-headline {
			font-size: 36px;
		}
		.door-stats {
			justify-content: space-between;
			gap: 12px;
		}
		.ledger-table thead,
		.col-rejected,
		.col-approved,
		.col-last,
		.ledger-table .num {
			display: none;
		}
		.ledger-table,
		.ledger-table tbody {
			display: block;
		}
		.ledger-row {
			display: grid;
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 4px 16px;
			align-items: center;
			padding: 16px;
			border-bottom: 1px solid var(--line);
		}
		.ledger-row:last-child {
			border-bottom: 0;
		}
		.ledger-table .ledger-row td {
			padding: 0;
			border: 0;
		}
		.ledger-row td:nth-child(2) {
			grid-row: 2;
		}
		.ledger-row .col-sensitivity {
			grid-area: 1 / 2 / 3 / 3;
			text-align: center;
		}
		.fighter {
			display: block;
			width: 40px;
			height: 40px;
			margin: 0 auto 4px;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.ledger-row {
			transition: none;
		}
	}
</style>
