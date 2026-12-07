<!-- A modal dialog on the native <dialog> element, so focus is trapped and Escape closes it. -->
<script lang="ts">
	import type { Snippet } from 'svelte';

	let { open, labelledBy, onClose, children }: { open: boolean; labelledBy: string; onClose: () => void; children: Snippet } = $props();
	let dialog: HTMLDialogElement | undefined = $state();

	$effect(() => {
		if (!dialog) return;
		if (open && !dialog.open) dialog.showModal();
		if (!open && dialog.open) dialog.close();
	});
</script>

<dialog bind:this={dialog} class="dialog" aria-labelledby={labelledBy} onclose={onClose}>
	{@render children()}
</dialog>

<style>
	.dialog {
		width: min(480px, calc(100vw - 32px));
		padding: 32px;
		background: var(--surface);
		color: var(--text);
		border: 1px solid var(--line-strong);
		border-radius: var(--radius);
		text-align: center;
	}
	.dialog::backdrop {
		background: rgb(0 0 0 / 60%);
		backdrop-filter: blur(4px);
	}
</style>
