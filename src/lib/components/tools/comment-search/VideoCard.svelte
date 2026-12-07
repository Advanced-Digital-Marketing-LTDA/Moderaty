<script lang="ts">
	import type { SearchVideo } from '$lib/tools/commentSearchTypes';
	import { formatCount } from '$lib/tools/commentSearchFormat';
	import { SEARCH_BOX_COPY, YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';

	/** `video` null draws the loading skeleton; `basePath` is the finder page the clear link returns to. */
	let { video, basePath = YOUTUBE_COMMENT_SEARCHER.path }: { video: SearchVideo | null; basePath?: string } = $props();
</script>

{#if video}
	<div class="video-card">
		{#if video.thumbnailUrl}
			<img class="thumb" src={video.thumbnailUrl} alt="" width="320" height="180" referrerpolicy="no-referrer" />
		{/if}
		<div class="title-row">
			<h2 class="title">{video.title}</h2>
			<a class="clear" href={basePath} aria-label={SEARCH_BOX_COPY.clearVideo(video.title)}>
				<svg viewBox="0 0 256 256" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M205.66,194.34a8,8,0,0,1-11.32,11.32L128,139.31,61.66,205.66a8,8,0,0,1-11.32-11.32L116.69,128,50.34,61.66A8,8,0,0,1,61.66,50.34L128,116.69l66.34-66.35a8,8,0,0,1,11.32,11.32L139.31,128Z" /></svg>
			</a>
		</div>
		<p class="meta">
			{#if video.channelTitle}<span class="channel">{video.channelTitle}</span>{/if}
			{#if video.viewCount !== null}<span>{formatCount(video.viewCount)} views</span>{/if}
			{#if video.commentCount !== null}<span>{formatCount(video.commentCount)} comments</span>{/if}
		</p>
	</div>
{:else}
	<div class="video-card" aria-busy="true" aria-label="Loading video">
		<div class="thumb skeleton"></div>
		<div class="skeleton line wide"></div>
		<div class="skeleton line"></div>
	</div>
{/if}

<style>
	.video-card {
		width: 100%;
		padding: 24px;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		text-align: left;
	}
	.thumb {
		display: block;
		width: 100%;
		height: auto;
		aspect-ratio: 16 / 9;
		object-fit: cover;
		border-radius: var(--radius-sm);
	}
	.title-row {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 16px;
		margin-top: 16px;
	}
	.title {
		margin: 0;
		font-size: 20px;
		line-height: 1.3;
		overflow-wrap: anywhere;
	}
	.clear {
		display: inline-grid;
		place-items: center;
		width: 36px;
		height: 36px;
		flex: none;
		border-radius: var(--radius-sm);
		color: var(--text);
	}
	.clear:hover {
		background: var(--surface-2);
	}
	.meta {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 0;
		margin: 8px 0 0;
		color: var(--text-2);
		font-size: 15px;
	}
	.meta span {
		white-space: nowrap;
	}
	/* The separator trails its item, as on the reference: a wrapped line starts with the next item, not a dot. */
	.meta span:not(:last-child)::after {
		content: '•';
		margin: 0 8px;
	}
	.channel {
		color: var(--text);
	}
	.line {
		width: 40%;
		height: 16px;
		margin-top: 16px;
	}
	.line.wide {
		width: 75%;
	}
</style>
