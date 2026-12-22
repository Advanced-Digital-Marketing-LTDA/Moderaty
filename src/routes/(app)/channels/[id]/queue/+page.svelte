<!-- Review queue (redesign spec Phase 4): Approve/Reject are the big
	 .row-action buttons with an optimistic use:enhance flow — 200ms
	 decision flash → the EXISTING form action fires (server untouched) →
	 the row collapses over 220ms → the row drops out of the single
	 queue-list state every visible pending count derives from. Failure
	 restores the row loudly. Delete/Ban keep the plain inline-confirm flow. -->

<script lang="ts">
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '$app/forms';
	import Skeleton from '$lib/Skeleton.svelte';
	import { autoRefresh } from '$lib/auto-refresh.svelte';
	import { relativeTime } from '$lib/relative-time';
	import ReplyTag from '$lib/ReplyTag.svelte';

	let { data, form } = $props();
	let confirming = $state<{ id: string; kind: 'delete' | 'ban' } | null>(null);

	// Author identifiers are never stored from fetched comments, so buttons
	// name their target with a short text preview instead of the (unknown)
	// author name (I13).
	const preview = (text: string) => (text.length > 40 ? `${text.slice(0, 40)}…` : text);

	// Reply rows say so in their accessible names (I13); top-level names are unchanged.
	const targetLabel = (comment: { text: string; isReply: boolean }, verb: string) =>
		`${verb}: ${preview(comment.text)}${comment.isReply ? ' (reply)' : ''}`;

	autoRefresh();

	// Auto-refresh can drop a comment from the queue while its confirmation
	// dialog is open; close the dialog rather than act on a stale target.
	$effect(() => {
		if (confirming && !data.pending?.some((c) => c.id === confirming?.id)) confirming = null;
	});

	// Optimistic decision state, keyed by comment id: the rendered list is
	// the server list viewed through these flags, so a mid-flight
	// invalidateAll (autoRefresh ticks every 15s) re-renders the same keyed
	// rows — never duplicates — and on failure the flags are cleared so the
	// server row reappears (server state wins).
	const FLASH_MS = 200;
	const EXIT_MS = 220;
	let flash = $state<Record<string, 'approve' | 'reject'>>({});
	let exiting = $state<Record<string, true>>({});
	let gone = $state<Record<string, true>>({});
	const timers = new Map<string, ReturnType<typeof setTimeout>>();

	// Single source of truth for the visible queue: the server list minus
	// settled removals. The layout tab-label count follows via revalidation.
	const visible = $derived((data.pending ?? []).filter((c) => !gone[c.id]));

	function clearDecision(id: string) {
		clearTimeout(timers.get(id));
		timers.delete(id);
		delete flash[id];
		delete exiting[id];
		delete gone[id];
	}

	function decide(id: string, kind: 'approve' | 'reject'): SubmitFunction {
		return () => {
			clearDecision(id);
			flash[id] = kind;
			const startedAt = Date.now();
			timers.set(
				id,
				setTimeout(() => {
					exiting[id] = true;
				}, FLASH_MS)
			);
			return async ({ result, update }) => {
				if (result.type === 'success') {
					// Let the full flash → collapse sequence play before the row
					// drops out of the list (fast local actions answer mid-flash).
					exiting[id] = true;
					const remaining = Math.max(0, FLASH_MS + EXIT_MS - (Date.now() - startedAt));
					timers.set(
						id,
						setTimeout(() => {
							gone[id] = true;
						}, remaining)
					);
				} else {
					// Loud restore: clear the optimistic flags so the row returns,
					// then update() surfaces the action's failure in the error-box.
					clearDecision(id);
				}
				await update();
			};
		};
	}
</script>

<svelte:head>
	<title>Moderaty — Review queue</title>
</svelte:head>

<!-- Accessible heading only: the shared channel header (h1) and the active
	 tab already identify this section visually. -->
<h2 class="sr-only">Review queue</h2>
<p class="page-sub">Borderline comments (AI score 0.51–0.75), AI-unavailable comments, and possible prompt-injection flags waiting for your decision.</p>

{#if data.pending === undefined}
	<Skeleton rows={3} />
{:else}
	{#if form?.error}<div class="error-box" role="alert">{form.error}</div>{/if}
	{#if form?.success}<div class="flash" role="status">{form.success}</div>{/if}

	<p class="muted">Queued comments may remain public on YouTube until their hold is confirmed; each row shows whether the hold has landed. Your action is final.</p>

	{#each visible as c (c.id)}
		<div class="row-wrap" class:exiting={exiting[c.id]}>
			<div class="row-inner">
				<div
					class="queue-row"
					class:flash-approve={flash[c.id] === 'approve'}
					class:flash-reject={flash[c.id] === 'reject'}
				>
					{#if flash[c.id]}
						<span class="stamp stamp-punch verdict {flash[c.id] === 'approve' ? 'ok' : 'danger'}" aria-hidden="true">{flash[c.id] === 'approve' ? 'Approved' : 'Rejected'}</span>
					{/if}
					<div class="row-body">
						<p class="row-time muted" title={c.publishedAt}>{relativeTime(c.publishedAt)}{#if c.isReply} <ReplyTag />{/if}</p>
						<blockquote class="quote">{c.text}</blockquote>
						{#if c.reason}
							<p class="queue-reason"><strong>Why queued:</strong> {c.reason}</p>
						{:else}
							<p class="queue-reason muted">Why queued: No reason was recorded.</p>
						{/if}
						{#if c.holdState === 'completed'}
							<p class="hold-state muted">Held on YouTube — not public.</p>
						{:else}
							<p class="hold-state">Hold requested — may still be public on YouTube.</p>
						{/if}
					</div>
					<div class="row-decide">
						{#if confirming?.id === c.id}
							<p style="margin:0 0 8px">
								{#if confirming.kind === 'delete'}
									Delete this comment? This can't be undone.
								{:else}
									Ban this comment's author? Their comments will be rejected and they'll be blocked.
								{/if}
							</p>
							<div style="display:flex; gap:8px">
								<form class="inline" method="POST" action={confirming.kind === 'delete' ? '?/del' : '?/ban'}>
									<input type="hidden" name="commentId" value={c.id} />
									<button class="btn danger small">
										Yes, {confirming.kind === 'delete' ? 'delete it' : 'ban them'}
									</button>
								</form>
								<button class="btn secondary small" type="button" onclick={() => (confirming = null)}>Cancel</button>
							</div>
						{:else}
							<div class="row-actions">
								<form class="inline" method="POST" action="?/approve" use:enhance={decide(c.id, 'approve')}>
									<input type="hidden" name="commentId" value={c.id} />
									<button
										class="row-action approve"
										disabled={!!flash[c.id] || !!exiting[c.id]}
										aria-label={targetLabel(c, 'Approve comment')}>Approve</button
									>
								</form>
								<form class="inline" method="POST" action="?/reject" use:enhance={decide(c.id, 'reject')}>
									<input type="hidden" name="commentId" value={c.id} />
									<button
										class="row-action reject"
										disabled={!!flash[c.id] || !!exiting[c.id]}
										aria-label={targetLabel(c, 'Reject comment')}>Reject</button
									>
								</form>
								<button
									class="btn danger small"
									type="button"
									aria-label={targetLabel(c, 'Delete comment')}
									onclick={() => (confirming = { id: c.id, kind: 'delete' })}
								>Delete</button>
								<button
									class="btn danger small"
									type="button"
									aria-label={targetLabel(c, 'Ban author of comment')}
									onclick={() => (confirming = { id: c.id, kind: 'ban' })}
								>Ban author</button>
							</div>
						{/if}
					</div>
				</div>
			</div>
		</div>
	{:else}
		<p class="queue-empty">Queue is clear. We are so back.</p>
	{/each}
{/if}

<style>
	/* Row exit: grid-rows 1fr → 0fr animates height without measuring;
	   opacity rides along (220ms --ease-out, spec §7). */
	.row-wrap {
		display: grid;
		grid-template-rows: 1fr;
		transition:
			grid-template-rows 220ms var(--ease-out),
			opacity 220ms var(--ease-out);
	}
	.row-wrap.exiting {
		grid-template-rows: 0fr;
		opacity: 0;
	}
	.row-inner {
		overflow: hidden;
		min-height: 0;
	}
	.queue-row {
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 1fr) 264px;
		gap: 16px 40px;
		align-items: center;
		margin-bottom: 12px;
		padding: 20px 24px;
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		transition: background-color 200ms var(--ease-out);
	}
	.queue-row.flash-approve {
		background-color: rgba(61, 220, 132, 0.12);
	}
	.queue-row.flash-reject {
		background-color: rgba(255, 49, 49, 0.12);
	}
	.row-time {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 0;
		font-size: 13px;
	}
	/* The comment is what the decision is about: the largest text in the card. */
	.queue-row .quote {
		margin: 4px 0 12px;
		padding: 0;
		background: none;
		font-size: 18px;
		line-height: 1.45;
		color: var(--text);
		overflow-wrap: anywhere;
	}
	/* Hold state line: quiet when the hold really landed, visibly flagged
	   while it is only requested — the row must never overclaim. */
	.queue-reason,
	.hold-state {
		display: inline;
		font-size: 13px;
		color: var(--text-2);
	}
	.queue-reason strong {
		font-weight: 400;
		color: var(--text-3);
	}
	.queue-reason::after {
		content: '·';
		margin: 0 4px 0 8px;
		color: var(--text-3);
	}
	.hold-state:not(.muted) {
		color: var(--amber);
	}
	.row-actions {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 8px;
	}
	/* Approve and Reject are the big pair; Delete and Ban stay quiet under them. */
	button.row-action {
		width: 100%;
		height: 44px;
		padding: 0;
		border: 1px solid var(--line-strong);
		border-radius: var(--radius-sm);
		background: var(--surface-2);
		font-family: inherit;
		font-size: 14px;
		text-decoration: none;
	}
	button.row-action.approve {
		color: var(--ok);
	}
	button.row-action.approve:hover {
		border-color: var(--ok);
	}
	button.row-action.reject {
		color: var(--accent);
	}
	button.row-action.reject:hover {
		border-color: var(--accent);
	}
	button.row-action:disabled {
		opacity: 0.4;
		cursor: default;
	}
	.row-actions :global(.btn.danger) {
		width: 100%;
		border-color: transparent;
		color: var(--text-2);
		font-weight: 500;
	}
	.row-actions :global(.btn.danger:hover) {
		color: var(--accent);
	}
	.verdict {
		position: absolute;
		right: 320px;
		top: 32%;
		z-index: 1;
		padding: 4px 16px;
		border-width: 4px;
		background: var(--bg);
		font-size: 28px;
	}
	.queue-empty {
		margin: 0;
		padding: 48px 0;
		font-size: 14px;
		color: var(--text-2);
	}
	@media (max-width: 860px) {
		.queue-row {
			grid-template-columns: minmax(0, 1fr);
			padding: 16px;
		}
		.verdict {
			right: 24px;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.row-wrap,
		.queue-row {
			transition: none;
		}
	}
</style>
