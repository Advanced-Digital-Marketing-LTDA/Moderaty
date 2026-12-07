<script lang="ts">
	import { FAILURE_COPY } from '$lib/tools/youtube-comment-search-content';
	import type { SearchFailure } from '$lib/tools/commentSearchTypes';
	import { minutesLabel } from '$lib/tools/commentSearchFormat';

	let { failure }: { failure: SearchFailure } = $props();

	const copy = $derived(FAILURE_COPY[failure.kind]);
	const body = $derived(failure.retryAfterSeconds === undefined ? copy.body : copy.body.replace('{minutes}', minutesLabel(failure.retryAfterSeconds)));
</script>

<div class="error-box failure" role="alert">
	<p class="failure-title">{copy.title}</p>
	<p class="failure-body">
		{body}
		{#if failure.kind === 'invalid_link'}<a href="#how-to-find">How to find the link</a>{/if}
	</p>
</div>

<style>
	.failure {
		width: 100%;
		margin: 16px 0 0;
		text-align: left;
	}
	.failure-title {
		margin: 0 0 4px;
		font-weight: 700;
	}
	.failure-body {
		margin: 0;
		color: var(--text);
	}
	.failure-body a {
		color: var(--text);
		text-decoration: underline;
		text-underline-offset: 3px;
		margin-left: 4px;
	}
</style>
