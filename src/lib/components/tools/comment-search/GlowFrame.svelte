<!--
	A spinning rainbow border with a blurred copy behind it, as on the reference tool: a conic gradient turns once
	every 5s. `glow` adds the blurred clouds; without it only the 1px border shows. The child sets its own fill and a
	radius 1px smaller than `radius`. Motion stops for visitors who ask for reduced motion.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';

	let { children, radius, glow = false }: { children: Snippet; radius: number; glow?: boolean } = $props();
</script>

<div class="glow-frame" class:glow style:--frame-radius="{radius}px">
	{@render children()}
</div>

<style>
	@property --glow-angle {
		syntax: '<angle>';
		initial-value: 0deg;
		inherits: false;
	}

	.glow-frame {
		position: relative;
		isolation: isolate;
		border-radius: var(--frame-radius);
	}

	.glow-frame::before,
	.glow-frame.glow::after {
		content: '';
		position: absolute;
		inset: -1px;
		z-index: -1;
		border-radius: calc(var(--frame-radius) + 1px);
		background: conic-gradient(from var(--glow-angle), red, #ff00bf, #8000ff, #0040ff, #0ff, #00ff40, #80ff00, #ffbf00, red);
		animation: glow-spin 5s linear infinite;
		pointer-events: none;
	}

	.glow-frame.glow::after {
		z-index: -2;
		filter: blur(100px);
	}

	@keyframes glow-spin {
		to {
			--glow-angle: 360deg;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.glow-frame::before,
		.glow-frame.glow::after {
			animation: none;
		}
	}
</style>
