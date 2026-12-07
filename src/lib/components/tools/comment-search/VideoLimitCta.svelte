<!-- Takes the link box's place once the day's videos are used up. Server-rendered, so it works without JavaScript. -->
<script lang="ts">
	import type { AllowanceTier } from '$lib/tools/commentSearchTypes';
	import { VIDEO_LIMIT_COPY } from '$lib/tools/youtube-comment-search-content';

	let { tier }: { tier: AllowanceTier } = $props();

	// A visitor is asked to sign up, a free account to buy; a paid account is told when the count resets.
	const PROMPT = {
		visitor: { title: VIDEO_LIMIT_COPY.visitorTitle, body: VIDEO_LIMIT_COPY.visitorBody, action: VIDEO_LIMIT_COPY.signUp },
		free: { title: VIDEO_LIMIT_COPY.freeTitle, body: VIDEO_LIMIT_COPY.freeBody, action: VIDEO_LIMIT_COPY.buy },
		paid: { title: VIDEO_LIMIT_COPY.accountTitle, body: VIDEO_LIMIT_COPY.accountBody, action: null }
	} as const satisfies Record<AllowanceTier, { title: string; body: string; action: string | null }>;
	const prompt = $derived(PROMPT[tier]);
</script>

<section class="limit-cta" aria-labelledby="video-limit-title">
	<h2 id="video-limit-title">{prompt.title}</h2>
	<p>{prompt.body}</p>
	{#if prompt.action}<a class="btn" href="/pricing">{prompt.action}</a>{/if}
</section>

<style>
	.limit-cta {
		width: 100%;
		padding: 24px;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		text-align: center;
	}
	h2 {
		margin: 0 0 8px;
		font-size: 22px;
		line-height: 1.25;
	}
	p {
		margin: 0 0 16px;
		color: var(--text-2);
	}
	p:last-child {
		margin-bottom: 0;
	}
</style>
