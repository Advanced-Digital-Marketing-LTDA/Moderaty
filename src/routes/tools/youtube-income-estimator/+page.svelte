<script lang="ts">
	// Retired URL from the estimator rename: it renders the calculator, whose canonical names the calculator URL.
	import CalculatorPage from '../youtube-money-calculator/+page.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

<CalculatorPage {data} />
