<!--
	Resets to the root layout: like the reference tool, the page has a bare header bar with only the wordmark, a
	full-height hero for the searcher, then the content sections and the site footer.
-->
<script lang="ts">
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import Footer from '$lib/components/landing/Footer.svelte';
	import SkipLink from '$lib/components/landing/SkipLink.svelte';
	import SearchTool from '$lib/components/tools/comment-search/SearchTool.svelte';
	import { copyText } from '$lib/tools/commentSearchClient';
	import {
		PROMO_COPY,
		SEARCHER_FAQ,
		SEARCHER_SECTIONS,
		YOUTUBE_COMMENT_SEARCHER
	} from '$lib/tools/youtube-comment-search-content';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const pageUrl = $derived(new URL(YOUTUBE_COMMENT_SEARCHER.path, data.siteOrigin).href);
	const schema = $derived({
		'@context': 'https://schema.org',
		'@graph': [
			{
				'@type': 'WebApplication',
				name: 'YouTube comment finder',
				url: pageUrl,
				applicationCategory: 'UtilitiesApplication',
				operatingSystem: 'Any',
				description: YOUTUBE_COMMENT_SEARCHER.description,
				offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
				inLanguage: 'en'
			},
			{
				'@type': 'FAQPage',
				mainEntity: SEARCHER_FAQ.map((entry) => ({
					'@type': 'Question',
					name: entry.q,
					acceptedAnswer: { '@type': 'Answer', text: entry.a }
				}))
			}
		]
	});

	const { explainer, howToFind, keyword, tools, why, signup } = SEARCHER_SECTIONS;

	let copiedQuestion = $state<{ id: string; ok: boolean } | null>(null);

	function faqId(question: string): string {
		return question
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-|-$/g, '');
	}

	async function copyQuestionLink(event: MouseEvent, id: string) {
		// The button sits inside <summary>; copying must not also open or close the question.
		event.preventDefault();
		const ok = await copyText(new URL(`#${id}`, window.location.href).href, navigator.clipboard, 'the question link');
		copiedQuestion = { id, ok };
	}
</script>

<BlogMeta
	title={YOUTUBE_COMMENT_SEARCHER.title}
	metaTitle={YOUTUBE_COMMENT_SEARCHER.metaTitle}
	description={YOUTUBE_COMMENT_SEARCHER.description}
	path={YOUTUBE_COMMENT_SEARCHER.path}
	origin={data.siteOrigin}
	{schema}
/>

<SkipLink target="searcher-main" />
<header class="bar">
	<a href="/" class="wordmark" aria-label="Moderaty home">Moderaty</a>
</header>

<main id="searcher-main" class="page" tabindex="-1">
	<section class="hero" aria-label="Comment finder">
		<SearchTool search={data.search} />
	</section>

	<div id="searcher-content" class="content">
		<section class="promo">
			<h2>{PROMO_COPY.title}</h2>
			<p>{PROMO_COPY.body}</p>
			<div class="promo-actions">
				<a class="btn" href={PROMO_COPY.primary.href}>{PROMO_COPY.primary.label}</a>
				<a class="btn secondary" href={PROMO_COPY.secondary.href}>{PROMO_COPY.secondary.label}</a>
			</div>
			<p class="promo-meta">{PROMO_COPY.meta}</p>
		</section>

		<section class="section">
			<h2>{explainer.title}</h2>
			{#each explainer.paragraphs as paragraph (paragraph)}<p>{paragraph}</p>{/each}
		</section>

		<section class="section reverse" id={howToFind.id}>
			<h2>{howToFind.title}</h2>
			<p>{howToFind.intro}</p>
			<ul>
				{#each howToFind.steps as step (step)}<li>{step}</li>{/each}
			</ul>
		</section>

		<section class="section">
			<h2>{keyword.title}</h2>
			{#each keyword.paragraphs as paragraph (paragraph)}<p>{paragraph}</p>{/each}
		</section>

		<section class="section reverse faq" id="faq">
			<h2>Frequently asked questions</h2>
			{#each SEARCHER_FAQ as entry (entry.q)}
				{@const id = faqId(entry.q)}
				<details {id} class="faq-item">
					<summary>
						<span class="question">{entry.q}</span>
						<button
							type="button"
							class="copy-question"
							aria-label="Copy link to the question: {entry.q}"
							onclick={(event) => copyQuestionLink(event, id)}
						>
							{copiedQuestion?.id === id ? (copiedQuestion.ok ? 'Copied' : 'Copy failed') : '#'}
						</button>
					</summary>
					<p>{entry.a}</p>
				</details>
			{/each}
		</section>

		<section class="section">
			<h2>{tools.title}</h2>
			<p>{tools.lead} <a href={tools.link.href}>{tools.link.label}</a> {tools.tail}</p>
		</section>

		<section class="section reverse">
			<h2>{why.title}</h2>
			<p>{why.body}</p>
		</section>

		<section class="section">
			<h2>{signup.title}</h2>
			<p>{signup.body}</p>
			<a class="btn" href={signup.cta.href}>{signup.cta.label}</a>
		</section>
	</div>
</main>

<Footer />

<style>
	.bar {
		display: flex;
		align-items: center;
		height: 48px;
		padding: 0 24px;
	}
	.wordmark {
		font-family: var(--font-mono);
		font-size: 14px;
		font-weight: 600;
		letter-spacing: 0.01em;
		color: var(--paper);
		text-decoration: none;
	}
	.page {
		animation: page-in 0.2s ease-out both;
	}
	.hero {
		display: flex;
		align-items: center;
		min-height: calc(100vh - 48px);
		min-height: calc(100svh - 48px);
		padding: 48px 24px 120px;
	}
	.content {
		max-width: 1040px;
		margin: 0 auto;
		padding: 0 24px 96px;
		font-size: 18px;
		line-height: 1.7;
	}
	.content h2 {
		margin: 0 0 16px;
		font-size: clamp(24px, 4vw, 32px);
		line-height: 1.25;
	}
	.content p {
		margin: 0 0 16px;
	}
	.content a:not(.btn) {
		color: var(--paper);
		text-decoration: underline;
		text-underline-offset: 4px;
	}
	.promo {
		margin-bottom: 64px;
		padding: 40px;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		text-align: center;
	}
	.promo-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 12px;
		margin: 24px 0 16px;
	}
	.promo-meta {
		color: var(--text-2);
		font-size: 15px;
	}
	.section {
		max-width: 720px;
		margin: 0 0 64px;
	}
	.section.reverse {
		margin-left: auto;
	}
	.section ul {
		margin: 0;
		padding-left: 24px;
	}
	.faq-item {
		border-bottom: 1px solid var(--line);
	}
	.faq-item summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		padding: 16px 0;
		font-weight: 700;
		cursor: pointer;
		list-style: none;
	}
	.faq-item summary::-webkit-details-marker {
		display: none;
	}
	.copy-question {
		flex: none;
		min-width: 36px;
		height: 32px;
		padding: 0 8px;
		background: none;
		border: 1px solid var(--line-strong);
		border-radius: var(--radius-sm);
		color: var(--text-2);
		font: inherit;
		font-size: 13px;
		cursor: pointer;
	}
	.faq-item p {
		color: var(--text-2);
	}
	@keyframes page-in {
		from {
			opacity: 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.page {
			animation: none;
		}
	}
	@media (max-width: 640px) {
		.promo {
			padding: 24px;
		}
	}
</style>
