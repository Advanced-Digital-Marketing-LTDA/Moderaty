<script lang="ts">
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import PublishedPages from '$lib/components/blogs/PublishedPages.svelte';
	import { MODERATION_GUIDE } from '$lib/blogs/moderation-guide';
	import { COMMENT_SETTINGS_GUIDE } from '$lib/blogs/comment-settings-guide';
	import { COMMENT_REVIEW_ROUTINE } from '$lib/blogs/comment-review-routine';
	import { MODERATOR_PERMISSIONS_GUIDE } from '$lib/blogs/moderator-permissions-guide';
	import { GUIDES_INDEX } from '$lib/blogs/guides-index';
	import type { PageData } from './$types';
	let { data }: { data: PageData } = $props();
</script>

<BlogMeta title={GUIDES_INDEX.title} description={GUIDES_INDEX.description} path={GUIDES_INDEX.path} origin={data.siteOrigin} />

<nav class="breadcrumbs" aria-label="Breadcrumb">
	<ol><li><a href="/">Home</a></li><li aria-current="page">Guides</li></ol>
</nav>
<h1>{GUIDES_INDEX.title}</h1>
<p>{GUIDES_INDEX.description}</p>
<article>
	<h2><a href={MODERATION_GUIDE.path}>{MODERATION_GUIDE.title}</a></h2>
	<p>{MODERATION_GUIDE.description}</p>
</article>
<article>
	<h2><a href={COMMENT_SETTINGS_GUIDE.path}>{COMMENT_SETTINGS_GUIDE.title}</a></h2>
	<p>{COMMENT_SETTINGS_GUIDE.description}</p>
</article>
<article>
	<h2><a href={COMMENT_REVIEW_ROUTINE.path}>{COMMENT_REVIEW_ROUTINE.title}</a></h2>
	<p>{COMMENT_REVIEW_ROUTINE.description}</p>
</article>
<article>
	<h2><a href={MODERATOR_PERMISSIONS_GUIDE.path}>{MODERATOR_PERMISSIONS_GUIDE.title}</a></h2>
	<p>{MODERATOR_PERMISSIONS_GUIDE.description}</p>
</article>
<PublishedPages pages={data.published} />
