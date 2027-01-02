<script lang="ts">
	// A link to a public page that may have a future publish date: its words
	// show without the link until the page is live.
	import type { Snippet } from 'svelte';
	import { page } from '$app/state';

	let { path, children }: { path: string; children: Snippet } = $props();

	let live = $derived.by(() => {
		const livePages: unknown = page.data.livePages;
		if (!Array.isArray(livePages)) throw new Error('PageLink needs livePages from the root layout.');
		return livePages.includes(path);
	});
</script>

{#if live}<a href={path}>{@render children()}</a>{:else}{@render children()}{/if}
