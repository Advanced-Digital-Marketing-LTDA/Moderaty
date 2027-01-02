<script lang="ts">
	let { pages }: { pages: { path: string; title: string; description: string }[] } = $props();
</script>

{#each pages as page (page.path)}
	<article>
		<h2><a href={page.path}>{page.title}</a></h2>
		<p>{page.description}</p>
	</article>
{/each}
