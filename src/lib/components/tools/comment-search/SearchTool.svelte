<!--
	The comment searcher hero: link box, video card, search form, results and their states. The address holds the
	search (?v= and &q=), so loading a video or searching is a navigation the server answers; further pages come
	from the JSON endpoint as the visitor scrolls.
-->
<script lang="ts">
	import { goto } from '$app/navigation';
	import { navigating } from '$app/state';
	import { onMount } from 'svelte';
	import EmptyState from '$lib/EmptyState.svelte';
	import type { AllowanceState, SearchFailure, SearchState } from '$lib/tools/commentSearchTypes';
	import { copyText, fetchNextPage, rawLinkHref } from '$lib/tools/commentSearchClient';
	import { applyPageResult, autoLoadTarget, freshPaging } from '$lib/tools/commentSearchPaging';
	import { parseYoutubeVideoId } from '$lib/tools/youtubeVideoId';
	import {
		FAILURE_COPY,
		SEARCH_BOX_COPY,
		TOAST_COPY,
		UPSELL_MODAL,
		YOUTUBE_COMMENT_SEARCHER,
		searchHref
	} from '$lib/tools/youtube-comment-search-content';
	import CommentCard from './CommentCard.svelte';
	import FailureBox from './FailureBox.svelte';
	import GlowFrame from './GlowFrame.svelte';
	import RateLimitModal from './RateLimitModal.svelte';
	import Toasts, { type Toast } from './Toasts.svelte';
	import UpsellModal from './UpsellModal.svelte';
	import VideoCard from './VideoCard.svelte';
	import VideoLimitCta from './VideoLimitCta.svelte';
	import VisuallyHidden from './VisuallyHidden.svelte';

	// basePath is the page the finder lives on: the public page, or the dashboard's (variant 'app', which has no
	// content below the tool to scroll to and no sign-up pitch).
	let {
		search,
		allowance,
		basePath = YOUTUBE_COMMENT_SEARCHER.path,
		variant = 'public'
	}: { search: SearchState | null; allowance: AllowanceState; basePath?: string; variant?: 'public' | 'app' } = $props();

	const TOAST_MS = 5_000;
	const COPIED_MS = 2_000;
	const nowMs = Date.now();

	let mounted = $state(false);
	// Writable deriveds: each answer from the server (and the server render, where effects never run) starts
	// from the typed text and a fresh page of results; typing and loading more then overwrite them.
	let linkText = $derived(search && !search.video ? search.input : '');
	let queryText = $derived(search?.query ?? '');
	let paging = $derived(freshPaging(search?.results?.nextPageToken ?? null));
	let loadingMore = $state(false);
	let loadMoreButton: HTMLButtonElement | undefined = $state();
	let rateModal = $state<{ open: boolean; seconds: number }>({ open: false, seconds: 60 });
	let upsellOpen = $state(false);
	let copied = $state(false);
	let toasts = $state<Toast[]>([]);
	let toastSeq = 0;

	const video = $derived(search?.video ?? null);
	const pendingUrl = $derived(navigating.to?.url.pathname === basePath ? navigating.to.url : null);
	const pending = $derived.by(() => {
		if (!pendingUrl) return null;
		if (pendingUrl.searchParams.get('q')) return 'search';
		return pendingUrl.searchParams.has('v') ? 'video' : null;
	});
	const resultCount = $derived((search?.results?.comments.length ?? 0) + paging.more.length);
	const signedIn = $derived(allowance.ok && allowance.allowance.tier !== 'visitor');
	// The day's videos are used up: the link box gives way to the sign-up prompt. An unread allowance shows its failure instead.
	const atVideoLimit = $derived(allowance.ok && (search?.failure?.kind === 'video_limit' || allowance.allowance.used >= allowance.allowance.limit));

	onMount(() => {
		mounted = true;
	});

	// Each answer from the server shows its own modals.
	$effect.pre(() => {
		const state = search;
		if (state?.failure?.kind === 'rate_limited') openRateModal(state.failure);
		else if (variant === 'public' && !signedIn && state?.results && state.video && isBusy(state.video)) showUpsellOncePerSession();
	});

	$effect(() => {
		const button = loadMoreButton;
		if (!button) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting) && !paging.autoLoadPaused) void loadMore();
		});
		observer.observe(button);
		return () => observer.disconnect();
	});

	function isBusy(v: NonNullable<SearchState['video']>): boolean {
		return (v.viewCount ?? 0) > UPSELL_MODAL.minViews || (v.commentCount ?? 0) > UPSELL_MODAL.minComments;
	}

	function showUpsellOncePerSession() {
		try {
			if (sessionStorage.getItem(UPSELL_MODAL.sessionKey)) return;
			sessionStorage.setItem(UPSELL_MODAL.sessionKey, 'shown');
		} catch (error) {
			console.error('[comment-search] session storage is unavailable, so the upsell can show again this session:', error);
		}
		upsellOpen = true;
	}

	function openRateModal(failure: SearchFailure) {
		upsellOpen = false;
		rateModal = { open: true, seconds: failure.retryAfterSeconds ?? rateModal.seconds };
	}

	function toast(text: string) {
		const id = ++toastSeq;
		toasts = [...toasts, { id, text }];
		setTimeout(() => dismissToast(id), TOAST_MS);
	}

	function dismissToast(id: number) {
		toasts = toasts.filter((item) => item.id !== id);
	}

	/** Loads the video as soon as the box holds a link YouTube would recognize. */
	function autoLoad() {
		const id = autoLoadTarget(linkText, pendingUrl?.searchParams.get('v') ?? null);
		if (id) void goto(searchHref(id, null, basePath));
	}

	function submitLink(event: SubmitEvent) {
		event.preventDefault();
		const id = parseYoutubeVideoId(linkText);
		void goto(id ? searchHref(id, null, basePath) : rawLinkHref(linkText, basePath));
	}

	async function paste() {
		if (!navigator.clipboard?.readText) {
			toast(TOAST_COPY.clipboardUnsupported);
			return;
		}
		let text: string;
		try {
			text = await navigator.clipboard.readText();
		} catch (error) {
			console.error('[comment-search] reading the clipboard failed:', error);
			toast(TOAST_COPY.clipboardFailed);
			return;
		}
		if (!text.trim()) {
			toast(TOAST_COPY.clipboardEmpty);
			return;
		}
		linkText = text.trim();
		if (!parseYoutubeVideoId(linkText)) {
			toast(TOAST_COPY.pastedNotUrl);
			return;
		}
		toast(TOAST_COPY.pasted);
		autoLoad();
	}

	function submitSearch(event: SubmitEvent) {
		event.preventDefault();
		if (!video || !queryText.trim()) return;
		void goto(searchHref(video.id, queryText.trim(), basePath));
	}

	async function copyLink() {
		if (!(await copyText(window.location.href, navigator.clipboard, 'the link'))) {
			toast(TOAST_COPY.copyFailed);
			return;
		}
		copied = true;
		setTimeout(() => (copied = false), COPIED_MS);
	}

	async function loadMore() {
		const pageToken = paging.nextToken;
		if (loadingMore || !pageToken || !video || !search?.query) return;
		loadingMore = true;
		paging = { ...paging, failure: null, autoLoadPaused: false };
		const started = paging;
		const firstPage = search.results?.comments ?? [];
		const result = await fetchNextPage({ videoId: video.id, query: search.query, pageToken });
		loadingMore = false;
		// A search submitted while this page loaded replaced `paging`; its answer is dropped, modal included.
		if (paging !== started) return;
		paging = applyPageResult(paging, started, firstPage, result);
		if (!result.ok && result.failure.kind === 'rate_limited') openRateModal(result.failure);
	}
</script>

<div class="tool">
	<header class="tool-head">
		<h1>{YOUTUBE_COMMENT_SEARCHER.title}</h1>
		{#if !video && pending !== 'video'}<p class="subtitle">{YOUTUBE_COMMENT_SEARCHER.subtitle}</p>{/if}
	</header>

	{#if pending === 'video'}
		<VideoCard video={null} />
		<span class="spinner" role="status" aria-label="Loading video"></span>
	{:else if video}
		<VideoCard {video} {basePath} />
		<form class="search-form" method="GET" action={basePath} onsubmit={submitSearch}>
			<input type="hidden" name="v" value={video.id} />
			<label for="comment-search-query"><VisuallyHidden>{SEARCH_BOX_COPY.searchLabel}</VisuallyHidden></label>
			<input
				id="comment-search-query"
				class="query"
				name="q"
				type="search"
				maxlength="200"
				autocomplete="off"
				placeholder={SEARCH_BOX_COPY.searchPlaceholder(video.title)}
				bind:value={queryText}
			/>
			<GlowFrame radius={12}>
				<button type="submit" class="search-button" disabled={mounted && (!queryText.trim() || pending === 'search')}>
					{pending === 'search' ? SEARCH_BOX_COPY.searching : SEARCH_BOX_COPY.searchButton}
				</button>
			</GlowFrame>
			<button type="button" class="btn secondary copy-link" onclick={copyLink}>
				<svg viewBox="0 0 256 256" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M240,88.23a54.43,54.43,0,0,1-16,37L189.25,160a54.27,54.27,0,0,1-38.63,16h-.05A54.63,54.63,0,0,1,96,119.84a8,8,0,0,1,16,.45A38.62,38.62,0,0,0,150.58,160h0a38.39,38.39,0,0,0,27.31-11.31l34.75-34.75a38.63,38.63,0,0,0-54.63-54.63l-11,11A8,8,0,0,1,135.7,59l11-11A54.65,54.65,0,0,1,224,48,54.86,54.86,0,0,1,240,88.23ZM109,185.66l-11,11A38.41,38.41,0,0,1,70.6,208h0a38.63,38.63,0,0,1-27.29-65.94L78,107.31A38.63,38.63,0,0,1,144,135.71a8,8,0,0,0,16,.45A54.86,54.86,0,0,0,144,96a54.65,54.65,0,0,0-77.27,0L32,130.75A54.62,54.62,0,0,0,70.56,224h0a54.28,54.28,0,0,0,38.64-16l11-11A8,8,0,0,0,109,185.66Z" /></svg>
				{copied ? SEARCH_BOX_COPY.linkCopied : SEARCH_BOX_COPY.copyLink}
			</button>
		</form>
	{:else if atVideoLimit && allowance.ok}
		<VideoLimitCta tier={allowance.allowance.tier} />
	{:else}
		<form class="link-form" method="GET" action={basePath} onsubmit={submitLink}>
			<GlowFrame radius={24} glow>
				<div class="link-field">
					<label for="comment-search-link"><VisuallyHidden>{SEARCH_BOX_COPY.urlLabel}</VisuallyHidden></label>
					<input
						id="comment-search-link"
						class="link-input"
						name="v"
						type="text"
						inputmode="url"
						autocomplete="off"
						spellcheck="false"
						placeholder={SEARCH_BOX_COPY.urlPlaceholder}
						bind:value={linkText}
						oninput={autoLoad}
					/>
					<button type="button" class="paste" aria-label={SEARCH_BOX_COPY.pasteLabel} onclick={paste}>
						<svg viewBox="0 0 256 256" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M200,32H163.74a47.92,47.92,0,0,0-71.48,0H56A16,16,0,0,0,40,48V216a16,16,0,0,0,16,16H200a16,16,0,0,0,16-16V48A16,16,0,0,0,200,32Zm-72,0a32,32,0,0,1,32,32H96A32,32,0,0,1,128,32Zm72,184H56V48H82.75A47.93,47.93,0,0,0,80,64v8a8,8,0,0,0,8,8h80a8,8,0,0,0,8-8V64a47.93,47.93,0,0,0-2.75-16H200Z" /></svg>
					</button>
				</div>
			</GlowFrame>
		</form>
	{/if}

	{#if pending === 'search'}
		<span class="spinner" role="status" aria-label="Searching comments"></span>
	{:else if search?.failure && search.failure.kind !== 'video_limit'}
		<FailureBox failure={search.failure} />
	{:else if !allowance.ok}
		<FailureBox failure={allowance.failure} />
	{:else if search?.results}
		<!-- An empty first page is no answer yet while YouTube has more pages: matches can still come. -->
		{#if resultCount === 0 && !paging.nextToken}
			<div class="no-match" role="status">
				<EmptyState title={FAILURE_COPY.no_match.title} hint={FAILURE_COPY.no_match.body} />
			</div>
		{:else}
			{#if resultCount > 0}<p class="result-count" role="status">{SEARCH_BOX_COPY.resultsFor(resultCount, search.query ?? '')}</p>{/if}
			<div class="results">
				{#each search.results.comments as comment, index (comment.id)}
					<CommentCard {comment} indexInBatch={index} {nowMs} />
				{/each}
				{#each paging.more as item (item.comment.id)}
					<CommentCard comment={item.comment} indexInBatch={item.index} {nowMs} />
				{/each}
			</div>
			{#if paging.failure}<FailureBox failure={paging.failure} />{/if}
			{#if paging.nextToken}
				<button
					type="button"
					class="btn secondary load-more"
					bind:this={loadMoreButton}
					aria-label={SEARCH_BOX_COPY.loadMore}
					disabled={loadingMore}
					onclick={() => void loadMore()}
				>
					{loadingMore ? SEARCH_BOX_COPY.loadingMore : SEARCH_BOX_COPY.loadMore}
					<svg viewBox="0 0 256 256" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z" /></svg>
				</button>
			{/if}
		{/if}
	{/if}

	{#if variant === 'public' && !video && !pending}
		<a class="scroll-hint" href="#searcher-content">
			{SEARCH_BOX_COPY.scrollHint}
			<svg class="bob" viewBox="0 0 256 256" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M205.66,149.66l-72,72a8,8,0,0,1-11.32,0l-72-72a8,8,0,0,1,11.32-11.32L120,196.69V40a8,8,0,0,1,16,0V196.69l58.34-58.35a8,8,0,0,1,11.32,11.32Z" /></svg>
		</a>
	{/if}
</div>

<RateLimitModal open={rateModal.open} retryAfterSeconds={rateModal.seconds} onClose={() => (rateModal = { ...rateModal, open: false })} />
<UpsellModal open={upsellOpen} onClose={() => (upsellOpen = false)} />
<Toasts {toasts} onDismiss={dismissToast} />

<style>
	.tool {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 24px;
		width: min(800px, 100%);
		margin: 0 auto;
	}
	.tool-head {
		text-align: center;
		animation: head-in 0.3s var(--ease-out) both;
	}
	h1 {
		margin: 0;
		font-size: clamp(28px, 5vw, 40px);
		line-height: 1.15;
		letter-spacing: -0.02em;
		background: linear-gradient(90deg, #ff8fa3, #b8f5c8);
		background-clip: text;
		-webkit-background-clip: text;
		color: transparent;
	}
	.subtitle {
		margin: 16px 0 0;
		color: var(--text-2);
		font-size: 17px;
	}
	.link-form {
		width: 100%;
	}
	.link-field {
		display: flex;
		align-items: center;
		height: 68px;
		padding: 0 12px 0 24px;
		background: var(--bg);
		border-radius: 23px;
		transition: box-shadow 150ms var(--ease-out);
	}
	.link-field:hover {
		box-shadow: 0 2px 12px rgb(0 0 0 / 8%);
	}
	.link-field:focus-within {
		box-shadow: 0 2px 16px rgb(0 0 0 / 12%);
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.link-input {
		flex: 1;
		min-width: 0;
		height: 100%;
		background: transparent;
		border: 0;
		color: var(--text);
		font: inherit;
		font-size: 16px;
	}
	/* The field's wrapper draws the focus ring instead (see .link-field:focus-within). */
	.link-input:focus-visible {
		outline: none;
	}
	.paste {
		display: grid;
		place-items: center;
		width: 44px;
		height: 44px;
		background: none;
		border: 0;
		border-radius: var(--radius-sm);
		color: var(--text);
		cursor: pointer;
	}
	.paste:hover {
		background: var(--surface-2);
	}
	.search-form {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 16px;
		width: 100%;
	}
	.query {
		width: 100%;
		height: 68px;
		padding: 0 24px;
		background: var(--surface);
		border: 1px solid var(--line-strong);
		border-radius: 24px;
		color: var(--text);
		font: inherit;
		font-size: 16px;
	}
	.search-button {
		display: block;
		height: 56px;
		padding: 0 40px;
		background: var(--accent);
		border: 0;
		border-radius: 11px;
		color: var(--bg);
		font: inherit;
		font-size: 16px;
		font-weight: 700;
		cursor: pointer;
	}
	/* Looks the same as enabled, as on the reference; never translucent, or the rainbow border's fill shows through. */
	.search-button:disabled {
		cursor: not-allowed;
	}
	/* A filled pill like the reference's grey Copy link button, in the dark palette. */
	.copy-link {
		height: 44px;
		padding: 0 24px;
		background: var(--surface-2);
		border-color: transparent;
	}
	.result-count {
		align-self: flex-start;
		margin: 0;
		color: var(--text-2);
		font-size: 14px;
	}
	.results {
		display: flex;
		flex-direction: column;
		gap: 16px;
		width: 100%;
	}
	.no-match {
		width: 100%;
	}
	.spinner {
		width: 28px;
		height: 28px;
		border: 3px solid var(--line-strong);
		border-top-color: var(--text);
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}
	.scroll-hint {
		position: fixed;
		bottom: 24px;
		left: 50%;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		color: var(--text-2);
		font-size: 15px;
		text-decoration: none;
		transform: translateX(-50%);
		animation: fade-in 0.4s var(--ease-out) 2s both;
	}
	.bob {
		animation: bob 2s ease-in-out infinite;
	}
	@keyframes head-in {
		from {
			opacity: 0;
			transform: translateY(-20px);
		}
	}
	@keyframes fade-in {
		from {
			opacity: 0;
		}
	}
	@keyframes bob {
		50% {
			transform: translateY(10px);
		}
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.tool-head,
		.scroll-hint,
		.bob,
		.spinner {
			animation: none;
		}
	}
</style>
