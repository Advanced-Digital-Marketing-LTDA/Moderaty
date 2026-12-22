<script lang="ts">
	import EmptyState from '$lib/EmptyState.svelte';
	import { autoRefresh } from '$lib/auto-refresh.svelte';
	import { relativeTime } from '$lib/relative-time';
	import ReplyTag from '$lib/ReplyTag.svelte';

	let { data, form } = $props();

	autoRefresh();

	function badgeClass(action: string): string {
		if (action === 'approve' || action === 'approved' || action === 'restore') return 'stamp ok';
		if (action === 'queue' || action === 'pending') return 'stamp attention';
		if (action === 'hold') return 'stamp held';
		if (action === 'dry-run') return 'stamp neutral';
		if (['rejected', 'deleted', 'reject', 'delete', 'ban'].includes(action))
			return 'stamp danger';
		return 'stamp neutral';
	}
</script>

<svelte:head>
	<title>Moderaty — Audit log</title>
</svelte:head>

<!-- Accessible heading only: the shared channel header (h1) and the active
	 tab already identify this section visually. -->
<h2 class="sr-only">Audit log</h2>
<p class="page-sub">
	Every moderation action, automatic or manual, newest first. Held and rejected comments can be
	restored here; deletions and author bans are permanent.
</p>

{#if data.dispatches.length || data.nextDispatchHref || data.firstDispatchHref}
	<div class="card">
		<h2>Pending YouTube actions</h2>
		{#each data.dispatches as comment (comment.id)}
			<p>{comment.text}<br /><small class="muted">{comment.id}</small></p>
			<p class="error-box" role="alert">
				Further actions are paused to protect the recorded decision.
				{#if comment.state === 'uncertain'}
					YouTube did not confirm the outcome. Contact support before changing this comment's moderation.
				{:else}
					The action is in progress. Check again shortly; if it stays pending, contact support.
				{/if}
			</p>
		{/each}
		<nav class="pager" aria-label="Pending YouTube action pages">
			{#if data.firstDispatchHref}<a class="btn secondary small" href={data.firstDispatchHref}>First pending actions</a>{/if}
			{#if data.nextDispatchHref}<a class="btn secondary small" href={data.nextDispatchHref}>More pending YouTube actions →</a>{/if}
		</nav>
	</div>
{/if}

{#if data.recovery.length || data.nextRecoveryHref || data.firstRecoveryHref}
	<div class="card">
		<h2>Comments needing recovery</h2>
		{#if data.recovery.length}
		<p class="error-box" role="alert">
			Automatic recovery is paused because these pending actions could not be verified.
			Restore only if you want the comment published on YouTube. Deleted comments and author bans cannot be reversed.
		</p>
		{:else}
			<p class="muted">Continue through the pending claims to check whether any need recovery.</p>
		{/if}
		{#each data.recovery as comment (`${comment.id}:${comment.restoreIntentId ?? ''}`)}
			<p>{comment.text}<br /><small class="muted">{comment.id}</small></p>
			{#if data.canRecover}
				<form method="POST" action="?/recoverRestore">
					<input type="hidden" name="commentId" value={comment.id} />
					<input type="hidden" name="expectedIntentId" value={comment.restoreIntentId ?? ''} />
					<label>
						<input type="checkbox" name="confirmRestore" value="yes" required />
						I want to publish this comment with a new restore request.
					</label>
					<button class="btn secondary small" type="submit" aria-label="Restore blocked comment {comment.id}">Restore comment</button>
				</form>
			{:else}
				<p class="muted">Ask your organization owner to choose whether to restore this comment.</p>
			{/if}
		{/each}
		<nav class="pager" aria-label="Pending claim pages">
			{#if data.firstRecoveryHref}<a class="btn secondary small" href={data.firstRecoveryHref}>First pending claims</a>{/if}
			{#if data.nextRecoveryHref}<a class="btn secondary small" href={data.nextRecoveryHref}>More pending claims →</a>{/if}
		</nav>
	</div>
{/if}

{#if form?.error}
	<p class="error-box" role="alert">{form.error}</p>
{/if}
{#if form?.success}
	<p class="flash" role="status">{form.success}</p>
{/if}

{#if data.entries.length === 0}
	<EmptyState
		title="No activity yet"
		hint="Every moderation action — automatic or manual — is recorded here."
	/>
{:else}
	<div class="card">
		<table class="stack-table log-table">
			<thead>
				<tr><th>Time</th><th>Action</th><th>Comment</th><th>Handle</th><th>Reason</th><th>Actor</th><th>Undo</th></tr>
			</thead>
			<tbody>
				{#each data.entries as e}
					<tr>
						<td class="muted self-named" data-label="Time" title={e.createdAt}>{relativeTime(e.createdAt)}</td>
						<td class="self-named" data-label="Action"><span class={badgeClass(e.action)}>{e.action}</span></td>
						<td class="muted self-named" data-label="Comment">
								{#if e.isReply}<ReplyTag /> {/if}
							{#if e.text}
								{e.text}
								<br /><small>{e.commentId}</small>
							{:else}
								{e.commentId}
							{/if}
						</td>
						<td class="muted" data-label="Handle">{e.authorHandle ?? '—'}</td>
						<td data-label="Reason">{e.reason}</td>
						<td class="muted" data-label="Actor">{e.actor}</td>
						<td class="self-named" data-label="Undo">
							{#if e.undoable === 'full'}
								<form method="POST" action="?/undo">
									<input type="hidden" name="commentId" value={e.commentId} />
									<button class="btn secondary small" type="submit" aria-label="Undo {e.action} on comment {e.commentId}">Undo</button>
								</form>
							{:else if e.undoable === 'comment-only'}
								<form method="POST" action="?/undo" title="Restores the comment — the author ban cannot be lifted via the YouTube API">
									<input type="hidden" name="commentId" value={e.commentId} />
									<button class="btn secondary small" type="submit" aria-label="Restore comment {e.commentId} (author ban stays)">Undo comment</button>
								</form>
							{/if}
						</td>
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
	{#if data.hasPrev || data.nextCursor}
		<nav class="pager" aria-label="Audit log pages">
			{#if data.hasPrev}
				<a class="btn secondary small" href="/channels/{data.ch.id}/log">← Newest</a>
			{/if}
			{#if data.nextCursor}
				<a class="btn secondary small" href="/channels/{data.ch.id}/log?before={encodeURIComponent(data.nextCursor)}">Older →</a>
			{/if}
		</nav>
	{/if}
{/if}

<div class="card danger-zone">
	<h2>Erase stored commenter handles</h2>
	<p class="muted">
		Commenter handles in this log are kept for 30 days, then erased automatically. Erase them all now.
	</p>
	<form method="POST" action="?/eraseHandles">
		<button
			class="btn danger small"
			type="submit"
			aria-label="Erase all stored commenter handles for this channel now">Erase handles now</button>
	</form>
</div>

<style>
	.log-table td:nth-child(3) {
		overflow-wrap: anywhere;
	}
	.log-table td:nth-child(1),
	.log-table td:nth-child(2) {
		white-space: nowrap;
	}
	/* Phones: stamp and time share the first line, then the comment, then the
	   handle, reason and actor as one run of labeled text. */
	@media (max-width: 760px) {
		.log-table td {
			display: inline;
			margin-right: 12px;
			font-size: 13px;
			color: var(--text-2);
		}
		.log-table td::before {
			display: inline;
			margin-right: 4px;
		}
		.log-table td:nth-child(1) {
			float: right;
			width: auto;
			margin: 0;
			line-height: 24px;
		}
		.log-table td:nth-child(2),
		.log-table td:nth-child(3) {
			display: block;
			width: auto;
			margin: 0 0 8px;
		}
		.log-table td:nth-child(3) {
			font-size: 15px;
			color: var(--text);
		}
		.log-table td:nth-child(7) {
			display: block;
			margin: 12px 0 0;
		}
		.log-table td:nth-child(7):not(:has(form)) {
			display: none;
		}
	}
</style>
