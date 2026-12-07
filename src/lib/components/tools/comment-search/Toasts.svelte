<script lang="ts" module>
	export interface Toast {
		id: number;
		text: string;
	}
</script>

<script lang="ts">
	import { TOAST_COPY } from '$lib/tools/youtube-comment-search-content';

	let { toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: number) => void } = $props();
</script>

<div class="toasts" role="status" aria-live="polite">
	{#each toasts as toast (toast.id)}
		<div class="toast">
			<span>{toast.text}</span>
			<button type="button" class="dismiss" aria-label="{TOAST_COPY.dismiss}: {toast.text}" onclick={() => onDismiss(toast.id)}>×</button>
		</div>
	{/each}
</div>

<style>
	.toasts {
		position: fixed;
		right: 16px;
		bottom: 16px;
		z-index: 50;
		display: flex;
		flex-direction: column;
		gap: 8px;
		max-width: min(360px, calc(100vw - 32px));
	}
	.toast {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 12px 16px;
		background: var(--surface-2);
		border: 1px solid var(--line-strong);
		border-radius: var(--radius-sm);
		font-size: 14px;
	}
	.dismiss {
		background: none;
		border: 0;
		color: var(--text);
		font-size: 18px;
		line-height: 1;
		cursor: pointer;
	}
</style>
