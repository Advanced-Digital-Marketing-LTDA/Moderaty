<!-- The Moderaty mark from the favicon: the M with the red underline. Decorative; the link around it carries the name. -->
<script lang="ts">
	let { size = 24 }: { size?: number } = $props();
</script>

<svg class="logo-mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
	<rect width="64" height="64" fill="#0a0a0c" />
	<polygon points="12,46 12,14 21,14 32,33 43,14 52,14 52,46 44,46 44,29 35,45 29,45 20,29 20,46" fill="#f4f4f2" />
	<rect x="12" y="51" width="40" height="4" fill="#ff3131" />
</svg>

<style>
	.logo-mark {
		display: block;
		flex: none;
	}
</style>
