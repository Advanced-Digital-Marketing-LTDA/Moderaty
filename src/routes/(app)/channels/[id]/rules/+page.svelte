<script lang="ts">
	import EmptyState from '$lib/EmptyState.svelte';

	let { data, form } = $props();
</script>

<svelte:head>
	<title>Moderaty — Rules</title>
</svelte:head>

<!-- Accessible heading only: the shared channel header (h1) and the active
	 tab already identify this section visually. -->
<h2 class="sr-only">Rules</h2>
<p class="page-sub">Keyword, regex, and blocked-user rules that act before AI scoring, on comments and, when reply moderation is on, on replies.</p>

{#if form?.error}<div class="error-box" role="alert">{form.error}</div>{/if}

<div class="card">
	<form method="POST" action="?/add" style="display:flex; gap:8px; flex-wrap:wrap">
		<select name="type" aria-label="Rule type">
			<option value="keyword">keyword</option>
			<option value="regex">regex</option>
			<option value="user">blocked user (channel ID)</option>
		</select>
		<input name="pattern" placeholder="pattern" aria-label="Rule pattern" style="flex:1; min-width:220px" required />
		<select name="action" aria-label="Rule action">
			<option value="hold">hold for review</option>
			<option value="reject">reject (hide)</option>
			<option value="delete">delete permanently</option>
			<option value="ban">reject + ban author</option>
		</select>
		<button class="btn" type="submit">Add rule</button>
	</form>
	{#if data.rs.length}
		<ul class="rows">
			{#each data.rs as r (r.id)}
				<li>
					<div class="row-copy">
						<span class="badge neutral">{r.type}</span> <code>{r.pattern}</code> <span class="outcome">→ <strong>{r.action}</strong></span>
					</div>
					<form class="inline" method="POST" action="?/remove">
						<input type="hidden" name="ruleId" value={r.id} />
						<button class="btn danger small" type="submit" aria-label="Delete rule {r.id}">Delete</button>
					</form>
				</li>
			{/each}
		</ul>
	{/if}
</div>

{#if !data.rs.length}
	<EmptyState
		title="No rules yet"
		hint="AI moderation applies to every comment except those from protected handles, and to replies when reply moderation is on for the channel. Rules add your own keywords, patterns, and blocked users."
	/>
{/if}

<h2 class="handles-title">Protected handles</h2>
<p class="page-sub">Handles are verified with YouTube. Protection follows the handle: whichever account currently holds it is protected.</p>
<p class="page-sub">{data.handles.length}/100 protected handles</p>

<div class="card">
	<form method="POST" action="?/addHandle" style="display:flex; gap:8px; flex-wrap:wrap; align-items:center">
		<label for="new-handle">Handle</label>
		<input
			id="new-handle"
			name="handle"
			placeholder="@handle"
			aria-label="Protected handle"
			style="flex:1; min-width:220px"
			required
		/>
		<button class="btn" type="submit">Add handle</button>
	</form>
	{#if data.handles.length}
		<ul class="rows">
			{#each data.handles as h (h.id)}
				<li>
					<div class="row-copy">
						<code>@{h.handle}</code>
						<p class="muted">Protection follows this handle. Its current owner is verified during each check.</p>
					</div>
					<form class="inline" method="POST" action="?/removeHandle">
						<input type="hidden" name="handleId" value={h.id} />
						<button class="btn danger small" type="submit" aria-label="Remove protected handle {h.handle}">Remove</button>
					</form>
				</li>
			{/each}
		</ul>
	{/if}
</div>

{#if !data.handles.length}
	<EmptyState
		title="No protected handles"
		hint="Add a handle whose comments should always be approved, skipping rules and AI scanning."
	/>
{/if}

<style>
	.rows {
		margin: 16px 0 0;
		padding: 0;
		list-style: none;
	}
	.rows li {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		padding: 12px 0;
		border-top: 1px solid var(--line);
	}
	.rows li:last-child {
		padding-bottom: 0;
	}
	.row-copy {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.row-copy p {
		margin: 0;
		font-size: 13px;
	}
	.outcome {
		white-space: nowrap;
	}
	.handles-title {
		margin: 48px 0 4px;
	}
	.page-sub:has(+ .page-sub) {
		margin-bottom: 4px;
	}
</style>
