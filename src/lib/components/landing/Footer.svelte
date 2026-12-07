<script lang="ts">
	import { GITHUB_URL, POLYFORM_URL, CONTACT_URL } from '$lib/landing/links';
	import AnalyticsPreference from '$lib/components/AnalyticsPreference.svelte';
	import { LEGAL_DOCS } from '$lib/landing/legal';
	import { COMMENTSHARK_COMPARISON } from '$lib/blogs/commentshark-comparison';
	import { YOUTUBE_MONEY_CALCULATOR } from '$lib/tools/youtube-money-content';
	import { YOUTUBE_COMMENT_SEARCHER } from '$lib/tools/youtube-comment-search-content';

</script>

<footer class="footer">
	<div class="footer-grid">
		<div>
			<div class="wordmark">Moderaty</div>
			<p class="tagline">Built by a creator who got tired of the comments.</p>
			<p class="made-in">
				<img
					src="/capybara-brazil-flag.webp"
					alt="Capybara holding a Brazilian flag"
					width="58"
					height="96"
					class="capy"
				/>
				<span>Made in Brazil</span>
			</p>
			<p class="lgpd-note">
				LGPD (Lei 13.709/2018) compliant. Commenter handles appear in the activity log for up
				to 30 days, then are erased automatically — erase them on demand at any time.
			</p>
			<nav class="footer-links" aria-label="Footer">
				<a href={GITHUB_URL} data-moderaty-event="source_click" data-moderaty-placement="footer" target="_blank" rel="noopener noreferrer" class="footer-link">GitHub</a>
				<a href={POLYFORM_URL} target="_blank" rel="noopener noreferrer" class="footer-link">PolyForm Shield License</a>
				<a href="/pricing" data-moderaty-event="pricing_click" data-moderaty-placement="footer" class="footer-link">Pricing</a>
				<a href="/#faq" class="footer-link">FAQ</a>
				<a href="/blogs/" class="footer-link">Blogs</a>
				<a href="/guides/" class="footer-link">Guides</a>
				<a href={YOUTUBE_MONEY_CALCULATOR.path} class="footer-link">{YOUTUBE_MONEY_CALCULATOR.title}</a>
				<a href={YOUTUBE_COMMENT_SEARCHER.path} class="footer-link">YouTube Comment Searcher</a>
				<a href={COMMENTSHARK_COMPARISON.path} class="footer-link">{COMMENTSHARK_COMPARISON.title}</a>
				{#each LEGAL_DOCS as doc (doc.slug)}
					<a href="/{doc.slug}" class="footer-link">{doc.label}</a>
				{/each}
				<a href={CONTACT_URL} data-moderaty-event="contact_click" data-moderaty-placement="footer" class="footer-link">Contact</a>
			</nav>
			<AnalyticsPreference />
		</div>
	</div>
</footer>

<style>
	.footer {
		border-top: 1px solid var(--line);
	}
	.footer-grid {
		max-width: 1152px;
		margin: 0 auto;
		padding: 64px 24px;
		display: grid;
		gap: 48px;
	}
	.wordmark {
		font-family: var(--font-mono);
		font-size: 14px;
		font-weight: 600;
		letter-spacing: 0.01em;
		color: var(--paper);
	}
	.tagline {
		margin: 16px 0 0;
		max-width: 40ch;
		line-height: 1.6;
		color: rgb(244 244 248 / 0.6);
	}
	.made-in {
		margin: 20px 0 0;
		display: flex;
		align-items: center;
		gap: 12px;
		font-family: var(--font-mono);
		font-size: 12px;
		letter-spacing: 0.01em;
		color: var(--text-muted);
	}
	.lgpd-note {
		margin: 20px 0 0;
		max-width: 44ch;
		font-family: var(--font-mono);
		font-size: 12px;
		line-height: 1.7;
		letter-spacing: 0.01em;
		color: var(--text-muted);
	}
	.capy {
		display: block;
		border-radius: var(--radius-sm);
		border: 1px solid var(--line);
	}
	.footer-links {
		margin-top: 24px;
		display: flex;
		flex-wrap: wrap;
		gap: 24px;
	}
	.footer-link {
		font-family: var(--font-mono);
		font-size: 12px;
		letter-spacing: 0.01em;
		color: var(--text-muted);
		text-decoration: none;
		transition: color 200ms ease;
	}
	.footer-link:hover {
		color: var(--paper);
	}
	@media (min-width: 1024px) {
		.footer-grid {
			grid-template-columns: 1fr 1fr;
		}
	}
</style>
