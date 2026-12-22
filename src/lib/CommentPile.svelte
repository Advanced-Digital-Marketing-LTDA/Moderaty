<!-- The pile: one slip per comment waiting for a decision, up to 55 slips.
	Decorative twin of the headline count next to it, so it is hidden from
	screen readers. An empty queue shows the grass everyone was told to touch. -->
<script lang="ts">
	let { count }: { count: number } = $props();

	const MAX = 55;
	const W = 440;
	const H = 232;
	// Deterministic jitter, so server and client draw the same pile.
	const jitter = (seed: number) => ((Math.sin(seed * 12.9898) * 43758.5453) % 1 + 1) % 1 - 0.5;

	const slips = $derived.by(() => {
		const total = Math.min(count, MAX);
		const base = Math.ceil((Math.sqrt(8 * total + 1) - 1) / 2);
		const scale = Math.min(1, 3.4 / Math.max(base, 1));
		const out: { x: number; y: number; r: number; s: number; w: number; tone: number }[] = [];
		for (let row = 0, left = total; left > 0; row += 1) {
			const inRow = Math.min(base - row, left);
			for (let i = 0; i < inRow; i += 1) {
				const seed = row * 17 + i * 7 + 3;
				out.push({
					x: W / 2 + (i - (inRow - 1) / 2) * 118 * scale + jitter(seed) * 26 * scale,
					y: H - 34 * scale - row * 46 * scale + jitter(seed + 1) * 6,
					r: jitter(seed + 2) * 16,
					s: scale,
					w: 48 + (jitter(seed + 3) + 0.5) * 34,
					tone: Math.floor((jitter(seed + 4) + 0.5) * 3)
				});
			}
			left -= inRow;
		}
		return out;
	});
	const blades = Array.from({ length: 64 }, (_, i) => ({
		x: 8 + i * 6.7,
		h: 34 + (jitter(i + 5) + 0.5) * 54,
		lean: jitter(i + 99) * 26,
		tone: i % 3
	}));
	// Crop the empty sky above a small pile.
	const top = $derived(count > 0 ? Math.max(0, Math.min(...slips.map((slip) => slip.y - 44 * slip.s))) : 120);
	const PAPER = ['#f4f4f2', '#e6e5e0', '#d6d5cf'];
	const GRASS = ['#4cc38a', '#3aa673', '#2c8259'];
</script>

<svg class="pile" viewBox="0 {top} {W} {H - top}" aria-hidden="true">
	{#if count > 0}
		{#each slips as slip, i (i)}
			<g transform="translate({slip.x} {slip.y}) rotate({slip.r}) scale({slip.s})">
				<path d="M-62-28H62a8 8 0 0 1 8 8V20a8 8 0 0 1-8 8H-40l-14 12v-12h-8a8 8 0 0 1-8-8V-20a8 8 0 0 1 8-8Z" fill={PAPER[slip.tone]} stroke="#111113" stroke-width="2" />
				<circle cx="-50" cy="-10" r="8" fill="#a5a49e" />
				<path d="M-34-10H{slip.w - 44}M-54 10H{slip.w - 24}" stroke="#85847e" stroke-width="5" stroke-linecap="round" />
			</g>
		{/each}
	{:else}
		{#each blades as b, i (i)}
			<path d="M{b.x - 3} {H}Q{b.x} {H - b.h * 0.6} {b.x + b.lean} {H - b.h}Q{b.x + 4} {H - b.h * 0.5} {b.x + 4} {H}Z" fill={GRASS[b.tone]} />
		{/each}
	{/if}
	<path d="M0 {H - 0.5}H{W}" stroke="#f4f4f2" stroke-opacity=".18" />
</svg>

<style>
	.pile {
		display: block;
		width: 100%;
		height: auto;
	}
</style>
