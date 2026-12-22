<script lang="ts">
	import DryRunDeploymentBanner from '$lib/DryRunDeploymentBanner.svelte';
	import Ticker from '$lib/Ticker.svelte';
	import { relativeTime } from '$lib/relative-time';
	import { runFailureAction } from '$lib/runHealth';

	let { data, children } = $props();

	const base = $derived(`/channels/${data.ch.id}`);
	const tabs = $derived([
		{ key: 'overview', label: 'Overview', href: base },
		{ key: 'rules', label: 'Rules', href: `${base}/rules` },
		{ key: 'queue', label: `Review queue (${data.pending})`, href: `${base}/queue` },
		{ key: 'feedback', label: 'Feedback', href: `${base}/feedback` },
		{ key: 'log', label: 'Audit log', href: `${base}/log` }
	]);

	// ARIA tablist keyboard pattern: Arrow keys move focus between tabs
	// (manual activation — Enter follows the link, since tabs are routes).
	function onTabKeydown(event: KeyboardEvent) {
		if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
		const current = event.currentTarget as HTMLAnchorElement;
		const links = Array.from(
			current.closest('[role="tablist"]')!.querySelectorAll<HTMLAnchorElement>('[role="tab"]')
		);
		const index = links.indexOf(current);
		if (index === -1) return;
		event.preventDefault();
		const next = event.key === 'ArrowRight' ? index + 1 : index - 1;
		links[(next + links.length) % links.length].focus();
	}
</script>

{#if data.maintenance}
	<!-- Mid-load outage: the (app) overlay only triggers on ITS layout data,
		so a channel-shell query that failed after a healthy shell load renders
		its own state instead of an empty header (I12). -->
	<div class="error-box" role="alert">
		<strong>Maintenance</strong> — Moderaty is temporarily unable to reach its database.
		Nothing on this page will work right now; try again in a minute.
	</div>
{:else}
	{#if data.dryRunDeployment}
		<DryRunDeploymentBanner />
	{/if}
	<header class="channel-header">
		<a class="link-u caps-label back-link" href="/dashboard">← Back to channels</a>
		<div class="channel-headline">
			<div class="channel-identity">
				<h1>{data.ch.title}</h1>
				<p class="mono channel-sub">
					ID: {data.ch.id} · Last checked {data.ch.lastRunAt ? relativeTime(data.ch.lastRunAt) : 'never'}
				</p>
			</div>
			<div class="channel-status">
				<div class="protected">
					{#if data.ch.active === 0}
						<span class="caps-label paused-label">Paused</span>
						<span class="protected-sub">
							{#if data.pending > 0}
								<a href="{base}/queue">{data.pending} comment{data.pending === 1 ? '' : 's'} waiting for review</a>
							{:else}
								moderation paused
							{/if}
						</span>
					{:else if data.ch.lastRunStatus === 'failed'}
						<!-- Same states as the dashboard cell — a failed channel must
							not read as healthy on its own tabs (codex, PR #142). -->
						<span class="caps-label failed-label">Check failed</span>
						<span class="protected-sub">
							{runFailureAction(data.ch.lastRunError)}
							{#if data.pending > 0}
								· <a href="{base}/queue">{data.pending} waiting for review</a>
							{/if}
						</span>
					{:else if data.ch.lastRunStatus === 'success'}
						<span class="caps-label protected-label">Protected</span>
						<span class="protected-sub">
							{#if data.pending > 0}
								<a href="{base}/queue">{data.pending} comment{data.pending === 1 ? '' : 's'} waiting for review</a>
							{:else}
								queue is clear
							{/if}
						</span>
					{:else}
						<span class="caps-label unchecked-label">Not checked yet</span>
						<span class="protected-sub">
							{#if data.pending > 0}
								<a href="{base}/queue">{data.pending} comment{data.pending === 1 ? '' : 's'} waiting for review</a>
							{/if}
						</span>
					{/if}
				</div>
				<div class="banned">
					<span class="banned-count"><Ticker value={data.banned} /></span>
					<span class="caps-label banned-label">Told to touch grass</span>
				</div>
			</div>
		</div>
	</header>

	<div class="tab-bar" role="tablist" aria-label="Channel sections">
		{#each tabs as tab (tab.key)}
			<a
				class="tab"
				class:active={data.tab === tab.key}
				role="tab"
				aria-selected={data.tab === tab.key}
				href={tab.href}
				onkeydown={onTabKeydown}>{tab.label}</a
			>
		{/each}
	</div>

	{@render children()}
{/if}

<style>
	.back-link {
		display: inline-block;
		margin-bottom: 16px;
		font-size: 13px;
		text-decoration: none;
	}
	.channel-headline {
		display: flex;
		justify-content: space-between;
		align-items: flex-end;
		gap: 24px;
		flex-wrap: wrap;
	}
	.channel-identity h1 {
		margin: 0 0 4px;
	}
	.channel-sub {
		margin: 0;
		font-size: 13px;
		color: var(--text-3);
		overflow-wrap: anywhere;
	}
	.channel-status {
		display: flex;
		gap: 40px;
	}
	.protected,
	.banned {
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		gap: 4px;
	}
	.protected .caps-label {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-size: 14px;
		color: var(--text);
	}
	.protected .caps-label::before {
		content: '';
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--text-3);
	}
	.protected .protected-label::before {
		background: var(--ok);
	}
	.protected .failed-label::before {
		background: var(--accent);
	}
	.protected .failed-label {
		color: var(--accent);
	}
	.protected-sub {
		font-size: 14px;
		color: var(--text-2);
	}
	.protected-sub a {
		color: var(--amber);
		text-underline-offset: 3px;
	}
	.banned-count {
		font-size: 20px;
		font-weight: 500;
		line-height: 1.2;
	}
	.tab-bar {
		display: flex;
		gap: 4px;
		margin: 24px 0 32px;
		border-bottom: 1px solid var(--line);
		overflow-x: auto;
		scrollbar-width: none;
	}
	.tab {
		flex: none;
		padding: 8px 12px 12px;
		font-size: 14px;
		font-weight: 500;
		color: var(--text-2);
		text-decoration: none;
		border-bottom: 2px solid transparent;
		transition: color 150ms var(--ease-out);
	}
	.tab:hover {
		color: var(--text);
	}
	.tab.active {
		color: var(--text);
		border-bottom-color: var(--text);
	}
	.tab:focus-visible {
		outline-offset: -4px;
	}
	@media (max-width: 860px) {
		.channel-status {
			width: 100%;
			justify-content: space-between;
			gap: 16px;
		}
	}
</style>
