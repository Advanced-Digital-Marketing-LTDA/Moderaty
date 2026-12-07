<!--
	Moderaty's movement behind the link box: two soft glows in the brand red and the "ok" green drift slowly back
	and forth on their own paths, out of step, so the hero is never still. The glows sit behind the child, which
	draws its own fill and border. Motion stops for visitors who ask for reduced motion.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';

	let { children }: { children: Snippet } = $props();
</script>

<div class="drift">
	<span class="glow red" aria-hidden="true"></span>
	<span class="glow green" aria-hidden="true"></span>
	<div class="drift-content">{@render children()}</div>
</div>

<style>
	.drift {
		position: relative;
		isolation: isolate;
		width: 100%;
	}
	.glow {
		position: absolute;
		z-index: -1;
		top: 50%;
		width: 55%;
		aspect-ratio: 1;
		border-radius: 50%;
		filter: blur(70px);
		opacity: 0.32;
		pointer-events: none;
	}
	.red {
		left: 0;
		background: var(--accent);
		animation: drift-red 14s ease-in-out infinite alternate;
	}
	.green {
		right: 0;
		background: var(--ok);
		opacity: 0.2;
		animation: drift-green 18s ease-in-out infinite alternate;
	}
	.drift-content {
		position: relative;
	}
	@keyframes drift-red {
		from {
			transform: translate(-10%, -60%) scale(0.9);
		}
		to {
			transform: translate(45%, -40%) scale(1.1);
		}
	}
	@keyframes drift-green {
		from {
			transform: translate(10%, -40%) scale(1.05);
		}
		to {
			transform: translate(-40%, -62%) scale(0.85);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.glow {
			animation: none;
			transform: translate(0, -50%);
		}
	}
</style>
