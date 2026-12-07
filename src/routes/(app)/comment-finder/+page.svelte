<script lang="ts">
	import SearchTool from '$lib/components/tools/comment-search/SearchTool.svelte';
	import { t } from '$lib/i18n/messages';
	import { APP_COMMENT_FINDER_PATH } from '$lib/tools/youtube-comment-search-content';

	let { data } = $props();
</script>

<svelte:head>
	<title>Moderaty — {t(data.locale ?? 'en', 'commentFinder')}</title>
</svelte:head>

<SearchTool search={data.search} allowance={data.allowance} basePath={APP_COMMENT_FINDER_PATH} variant="app" />
