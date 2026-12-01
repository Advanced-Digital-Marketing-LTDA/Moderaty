<script lang="ts">
	import Reveal from './Reveal.svelte';
	import BonkQueue from './BonkQueue.svelte';
	import { LOGIN_URL } from '$lib/landing/links';
</script>

<section id="top" class="hero">
	<div class="hero-grid">
		<div class="hero-copy">
			<Reveal amount={0.1}>
				<p class="eyebrow"><span class="eyebrow-mark">{'//'}</span> AI YouTube comment moderation.</p>
			</Reveal>
			<Reveal amount={0.1} delay={0.08}>
				<h1>Never read another hate comment.</h1>
				<p class="tagline">Trolls get <span class="marker">the hammer</span></p>
			</Reveal>
			<Reveal amount={0.1} delay={0.16}>
				<p class="sub">
					Reading the comments is the job nobody hired you for. Moderaty checks published
					comments and replies on your connected YouTube channels. Your
					rules swing first, AI scoring handles the rest, and the borderline ones wait in
					your review queue. No auto-replies. No posting as you. Just bonks.
				</p>
			</Reveal>
			<Reveal amount={0.1} delay={0.24}>
				<div class="cta-row">
					<a href={LOGIN_URL} data-moderaty-event="connect_click" data-moderaty-placement="hero" class="btn-press cta-primary">Connect your YouTube channel</a>
					<a href="/pricing" class="btn-press cta-ghost">See pricing</a>
				</div>
			</Reveal>
		</div>
		<Reveal class="hero-queue" amount={0.1} delay={0.2}>
			<BonkQueue />
		</Reveal>
	</div>
</section>

<style>
	.hero {
		display: flex;
		align-items: center;
		min-height: 100dvh;
		padding-top: 80px;
	}
	.hero-grid {
		max-width: 1152px;
		width: 100%;
		min-width: 0;
		margin: 0 auto;
		padding: 64px 24px;
		display: grid;
		align-items: center;
		gap: 48px;
	}
	.hero-copy {
		min-width: 0;
	}
	.eyebrow {
		font-family: var(--font-mono);
		font-size: 12px;
		letter-spacing: 0.01em;
		color: var(--text-muted);
		margin: 0;
	}
	.eyebrow-mark {
		color: var(--ban);
	}
	h1,
	.tagline {
		max-width: 20ch;
		text-wrap: balance;
		font-family: var(--font-display);
		font-weight: 600;
		line-height: 1.02;
		letter-spacing: -0.02em;
		color: var(--paper);
	}
	h1 {
		margin: 20px 0 0;
		font-size: 48px;
	}
	.tagline {
		margin: 16px 0 0;
		font-size: 32px;
	}
	.sub {
		margin: 24px 0 0;
		max-width: 52ch;
		font-size: 18px;
		line-height: 1.6;
		color: rgb(244 244 248 / 0.7);
	}
	.cta-row {
		margin-top: 32px;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 16px;
	}
	.cta-primary {
		border-radius: var(--radius-sm);
		background: var(--ban);
		color: var(--ink);
		font-size: 16px;
		font-weight: 600;
		padding: 16px 28px;
		text-decoration: none;
	}
	.cta-ghost {
		border-radius: var(--radius-sm);
		border: 1px solid var(--line);
		color: var(--paper);
		font-size: 16px;
		font-weight: 500;
		padding: 16px 28px;
		text-decoration: none;
		transition: border-color 200ms ease;
	}
	.cta-ghost:hover {
		border-color: rgb(244 244 248 / 0.4);
	}
	:global(.hero-queue) {
		min-width: 0;
	}
	@media (min-width: 768px) {
		h1 {
			font-size: 64px;
		}
		.tagline {
			font-size: 48px;
		}
	}
	@media (min-width: 1024px) {
		.hero-grid {
			grid-template-columns: 1.15fr 1fr;
		}
	}
</style>
