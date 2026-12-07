<!--
	Resets past the tools layout to render the editorial layout itself with the Moderaty mark in the nav. The finder
	sits at the top of the article, then the promo, the content sections, the FAQ (always open) and the sign-up pitch.
-->
<script lang="ts">
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import EditorialLayout from '$lib/components/blogs/EditorialLayout.svelte';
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

	async function copyQuestionLink(id: string) {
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

<EditorialLayout mark>
	<section class="hero" aria-label="Comment finder">
		<SearchTool search={data.search} allowance={data.allowance} />
	</section>

	<div class="content">
		<section class="promo">
			<h2>{PROMO_COPY.title}</h2>
			<p>{PROMO_COPY.body}</p>
			<div class="promo-actions">
				<a class="btn" href={PROMO_COPY.primary.href}>{PROMO_COPY.primary.label}</a>
				<a class="btn secondary" href={PROMO_COPY.secondary.href}>{PROMO_COPY.secondary.label}</a>
			</div>
			<p class="promo-meta">{PROMO_COPY.meta}</p>
		</section>

		<section>
			<h2>{explainer.title}</h2>
			{#each explainer.paragraphs as paragraph (paragraph)}<p>{paragraph}</p>{/each}
		</section>

		<section id={howToFind.id}>
			<h2>{howToFind.title}</h2>
			<p>{howToFind.intro}</p>
			<ul>
				{#each howToFind.steps as step (step)}<li>{step}</li>{/each}
			</ul>
		</section>

		<section>
			<h2>{keyword.title}</h2>
			{#each keyword.paragraphs as paragraph (paragraph)}<p>{paragraph}</p>{/each}
		</section>

		<section class="faq" id="faq">
			<h2>Frequently asked questions</h2>
			{#each SEARCHER_FAQ as entry (entry.q)}
				{@const id = faqId(entry.q)}
				<div class="faq-item">
					<div class="faq-head">
						<h3 {id}>{entry.q}</h3>
						<button
							type="button"
							class="copy-question"
							aria-label="Copy link to the question: {entry.q}"
							onclick={() => copyQuestionLink(id)}
						>
							{copiedQuestion?.id === id ? (copiedQuestion.ok ? 'Copied' : 'Copy failed') : '#'}
						</button>
					</div>
					<p>{entry.a}</p>
				</div>
			{/each}
		</section>

		<section>
			<h2>{tools.title}</h2>
			<p>{tools.lead} <a href={tools.link.href}>{tools.link.label}</a> {tools.tail}</p>
		</section>

		<section>
			<h2>{why.title}</h2>
			<p>{why.body}</p>
		</section>

		<section>
			<h2>{signup.title}</h2>
			<p>{signup.body}</p>
			<a class="btn" href={signup.cta.href}>{signup.cta.label}</a>
		</section>
	</div>
</EditorialLayout>

<style>
	.hero {
		padding: 16px 0 48px;
	}
	/* Above the finder's drift glow, which spreads down from the link box. */
	.content {
		position: relative;
		z-index: 1;
	}
	.promo {
		margin: 16px 0 24px;
		padding: 32px;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
	}
	.promo h2 {
		margin-top: 0;
	}
	.promo-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 12px;
		margin: 8px 0 16px;
	}
	.promo-meta {
		margin: 0;
		color: var(--text-2);
		font-size: 15px;
	}
	.content ul {
		margin: 0 0 24px;
		padding-left: 24px;
	}
	.faq-item {
		padding: 20px 0;
		border-top: 1px solid var(--line);
	}
	.faq-item:last-child {
		border-bottom: 1px solid var(--line);
	}
	.faq-head {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 16px;
	}
	.faq-head h3 {
		margin: 0 0 8px;
		font-size: 20px;
		line-height: 1.35;
	}
	.faq-item p {
		margin: 0;
		color: var(--text-2);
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
	.copy-question:hover {
		color: var(--text);
	}
	@media (max-width: 640px) {
		.promo {
			padding: 24px;
		}
	}
</style>
