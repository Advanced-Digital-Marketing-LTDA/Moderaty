<script lang="ts">
	import { RATE_LIMIT_MODAL } from '$lib/tools/youtube-comment-search-content';
	import { minutesLabel } from '$lib/tools/commentSearchFormat';
	import Dialog from './Dialog.svelte';

	let { open, retryAfterSeconds, onClose }: { open: boolean; retryAfterSeconds: number; onClose: () => void } = $props();
</script>

<Dialog {open} labelledBy="rate-limit-title" {onClose}>
	<p class="alert-icon" aria-hidden="true">!</p>
	<h2 id="rate-limit-title">{RATE_LIMIT_MODAL.title}</h2>
	<p>{RATE_LIMIT_MODAL.body.replace('{minutes}', minutesLabel(retryAfterSeconds))}</p>
	<a class="btn" href="/contact">{RATE_LIMIT_MODAL.contact} →</a>
	<button type="button" class="not-now" onclick={onClose}>{RATE_LIMIT_MODAL.dismiss}</button>
</Dialog>

<style>
	.alert-icon {
		display: grid;
		place-items: center;
		width: 48px;
		height: 48px;
		margin: 0 auto 16px;
		border-radius: 50%;
		background: var(--danger-soft);
		color: var(--danger);
		font-size: 24px;
		font-weight: 800;
	}
	h2 {
		margin: 0 0 8px;
		font-size: 22px;
	}
	p {
		margin: 0 0 24px;
		color: var(--text-2);
	}
	.btn {
		width: 100%;
	}
	.not-now {
		display: block;
		margin: 16px auto 0;
		background: none;
		border: 0;
		color: var(--text-2);
		font: inherit;
		text-decoration: underline;
		text-underline-offset: 3px;
		cursor: pointer;
	}
</style>
