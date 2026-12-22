<script lang="ts">
	import '$lib/app-ui.css';

	let { data, form } = $props();
</script>

<svelte:head>
	<title>Moderaty — Choose a channel</title>
</svelte:head>

<main class="app-ui solo">
	<div class="card">
		<h1>Choose a channel</h1>
		<p class="muted">This Google account owns several YouTube channels. Pick the one Moderaty should moderate.</p>

		{#if form?.error}
			<p class="error-box" role="alert">{form.error}</p>
		{/if}

		<form method="POST">
			<fieldset>
				<legend>Your channels</legend>
				{#each data.channels as channel (channel.id)}
					<label class="check">
						<input type="radio" name="channel" value={channel.id} required />
						<span>{channel.title}</span>
					</label>
				{/each}
			</fieldset>
			<button class="btn" type="submit">Connect selected channel</button>
		</form>
	</div>
</main>

<style>
	form {
		display: grid;
		gap: 16px;
		margin-top: 16px;
	}
	fieldset {
		display: grid;
		gap: 12px;
		border: none;
		padding: 0;
		margin: 0;
	}
	legend {
		padding: 0;
		font-weight: 600;
		margin-bottom: 8px;
	}
	.check {
		display: flex;
		align-items: center;
		gap: 12px;
	}
	input {
		width: 18px;
		height: 18px;
		margin: 0;
		accent-color: var(--text);
	}
</style>
