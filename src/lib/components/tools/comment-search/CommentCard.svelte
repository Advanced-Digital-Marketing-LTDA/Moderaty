<script lang="ts">
	import type { SearchComment } from '$lib/tools/commentSearchTypes';
	import { avatarInitial, formatCount, isTruncated, relativeTime, revealDelaySeconds } from '$lib/tools/commentSearchFormat';
	import { SEARCH_BOX_COPY } from '$lib/tools/youtube-comment-search-content';
	import VisuallyHidden from './VisuallyHidden.svelte';

	let { comment, indexInBatch, nowMs }: { comment: SearchComment; indexInBatch: number; nowMs: number } = $props();

	let textEl: HTMLParagraphElement | undefined = $state();
	let truncated = $state(false);
	let expanded = $state(false);
	// The server renders the whole text: without JavaScript there is no Show more, so nothing can stay hidden.
	let hydrated = $state(false);
	$effect(() => {
		hydrated = true;
	});
	const textId = $derived(`comment-text-${comment.id}`);

	// Measured in the browser: only a comment the five-line clamp actually cuts off gets the toggle.
	$effect(() => {
		const el = textEl;
		if (!el || !hydrated) return;
		const measure = () => {
			if (!expanded) truncated = isTruncated(el);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	});
</script>

<article class="comment-card" class:reply={comment.isReply} style:animation-delay="{revealDelaySeconds(indexInBatch)}s">
	<header class="comment-head">
		{#if comment.avatarUrl}
			<img class="avatar" src={comment.avatarUrl} alt="" width="40" height="40" loading="lazy" referrerpolicy="no-referrer" />
		{:else}
			<span class="avatar initial" aria-hidden="true">{avatarInitial(comment.author)}</span>
		{/if}
		<div class="who">
			<p class="author">
				{comment.author}
				{#if comment.isReply}<span class="reply-tag">{SEARCH_BOX_COPY.reply}</span>{/if}
			</p>
			<p class="when"><time datetime={comment.publishedAt}>{relativeTime(comment.publishedAt, nowMs)}</time></p>
		</div>
	</header>
	<p class="text" class:clamped={hydrated && !expanded} id={textId} bind:this={textEl}>{comment.text}</p>
	{#if truncated}
		<button
			type="button"
			class="toggle"
			aria-expanded={expanded}
			aria-controls={textId}
			aria-label={expanded ? SEARCH_BOX_COPY.showLessLabel(comment.author) : SEARCH_BOX_COPY.showMoreLabel(comment.author)}
			onclick={() => (expanded = !expanded)}
		>
			{expanded ? SEARCH_BOX_COPY.showLess : SEARCH_BOX_COPY.showMore}
		</button>
	{/if}
	<footer class="comment-foot">
		{#if comment.likeCount !== null}
			<span class="stat">
				<svg viewBox="0 0 256 256" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M234,80.12A24,24,0,0,0,216,72H160V56a40,40,0,0,0-40-40,8,8,0,0,0-7.16,4.42L75.06,96H32a16,16,0,0,0-16,16v88a16,16,0,0,0,16,16H204a24,24,0,0,0,23.82-21l12-96A24,24,0,0,0,234,80.12ZM32,112H72v88H32ZM223.94,97l-12,96a8,8,0,0,1-7.94,7H88V105.89l36.71-73.43A24,24,0,0,1,144,56V80a8,8,0,0,0,8,8h64a8,8,0,0,1,7.94,9Z" /></svg>
				{formatCount(comment.likeCount)}<VisuallyHidden> likes</VisuallyHidden>
			</span>
		{/if}
		{#if comment.replyCount !== null}
			<span class="stat">
				<svg viewBox="0 0 256 256" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M216,48H40A16,16,0,0,0,24,64V224a15.85,15.85,0,0,0,9.24,14.5A16.13,16.13,0,0,0,40,240a15.89,15.89,0,0,0,10.25-3.78l.09-.07L83,208H216a16,16,0,0,0,16-16V64A16,16,0,0,0,216,48Zm0,144H80a8,8,0,0,0-5.23,1.95L40,224V64H216Z" /></svg>
				{formatCount(comment.replyCount)}<VisuallyHidden> replies</VisuallyHidden>
			</span>
		{/if}
		<a class="see" href={comment.url} target="_blank" rel="noopener noreferrer" aria-label="See the comment by {comment.author} on YouTube">{SEARCH_BOX_COPY.seeOnYoutube}</a>
	</footer>
</article>

<style>
	.comment-card {
		padding: 16px;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		text-align: left;
		animation: card-in 0.3s var(--ease-out) both;
	}
	.comment-card.reply {
		margin-left: 24px;
	}
	.comment-head {
		display: flex;
		gap: 12px;
		align-items: center;
	}
	.avatar {
		width: 40px;
		height: 40px;
		flex: none;
		border-radius: 50%;
		object-fit: cover;
	}
	.initial {
		display: grid;
		place-items: center;
		background: var(--surface-2);
		border: 1px solid var(--line-strong);
		font-weight: 700;
	}
	.author {
		margin: 0;
		font-weight: 700;
		overflow-wrap: anywhere;
	}
	.reply-tag {
		margin-left: 8px;
		padding: 2px 6px;
		border: 1px solid var(--line-strong);
		border-radius: var(--radius-xs);
		font-size: 12px;
		font-weight: 600;
		color: var(--text-2);
	}
	.when {
		margin: 0;
		font-size: 14px;
		color: var(--text-2);
	}
	.text {
		margin: 12px 0;
		white-space: pre-line;
		overflow-wrap: anywhere;
	}
	.text.clamped {
		display: -webkit-box;
		-webkit-line-clamp: 5;
		line-clamp: 5;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.toggle {
		margin: -4px 0 12px;
		padding: 0;
		background: none;
		border: 0;
		color: var(--text);
		font: inherit;
		font-size: 14px;
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 3px;
		cursor: pointer;
	}
	.comment-foot {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 12px;
		font-size: 14px;
		color: var(--text-2);
	}
	.stat {
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.see {
		color: var(--text);
		text-decoration: underline;
		text-underline-offset: 3px;
	}
	@keyframes card-in {
		from {
			opacity: 0;
			transform: translateY(8px);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.comment-card {
			animation: none;
		}
	}
</style>
