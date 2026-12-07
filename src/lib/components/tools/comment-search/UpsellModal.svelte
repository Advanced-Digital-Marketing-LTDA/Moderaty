<script lang="ts">
	import { UPSELL_MODAL } from '$lib/tools/youtube-comment-search-content';
	import Dialog from './Dialog.svelte';

	let { open, onClose }: { open: boolean; onClose: () => void } = $props();
</script>

<Dialog {open} labelledBy="upsell-title" {onClose}>
	<h2 id="upsell-title">{UPSELL_MODAL.title}</h2>
	<p class="pitch">{UPSELL_MODAL.body}</p>
	<ul>
		{#each UPSELL_MODAL.bullets as bullet (bullet)}
			<li>
				<span class="tick" aria-hidden="true">✓</span>{bullet}
			</li>
		{/each}
	</ul>
	<a class="btn" href="/login" target="_blank" rel="noopener">{UPSELL_MODAL.cta}</a>
	<p class="trust">{UPSELL_MODAL.trust}</p>
	<button type="button" class="not-now" onclick={onClose}>{UPSELL_MODAL.dismiss}</button>
</Dialog>

<style>
	h2 {
		margin: 0 0 12px;
		font-size: 26px;
		line-height: 1.2;
		background: linear-gradient(90deg, var(--accent), #ffbf00);
		background-clip: text;
		-webkit-background-clip: text;
		color: transparent;
	}
	.pitch {
		margin: 0 0 20px;
		color: var(--text-2);
	}
	ul {
		margin: 0 0 24px;
		padding: 0;
		list-style: none;
		text-align: left;
	}
	li {
		display: flex;
		gap: 12px;
		align-items: flex-start;
		margin-bottom: 12px;
	}
	.tick {
		display: grid;
		place-items: center;
		width: 24px;
		height: 24px;
		flex: none;
		border-radius: 50%;
		background: var(--surface-2);
		color: var(--ok);
		font-size: 14px;
	}
	.btn {
		width: 100%;
	}
	.trust {
		margin: 12px 0 0;
		font-size: 14px;
		color: var(--text-2);
	}
	.not-now {
		margin-top: 12px;
		padding: 6px 12px;
		background: var(--surface-2);
		border: 0;
		border-radius: var(--radius-sm);
		color: var(--text);
		font: inherit;
		cursor: pointer;
	}
</style>
