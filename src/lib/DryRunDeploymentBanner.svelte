<!-- Shown on the dashboard and every channel tab when the server runs with
	DRY_RUN=true (MD-110). Messaging only: dry-run behavior itself is unchanged (I8). -->
<div class="dry-run-banner" role="status" data-testid="dry-run-deployment-banner">
	<strong>Dry-run deployment.</strong>
	This server runs with <code>DRY_RUN=true</code>, so Moderaty scores comments and logs what it would do,
	but nothing on YouTube is hidden, deleted or banned. The live scan also keeps re-checking the newest
	comments instead of moving on. Set <code>DRY_RUN=false</code> to moderate.
</div>

<style>
	.dry-run-banner {
		margin: 0 0 16px;
		padding: 12px;
		border: 1px solid var(--accent);
		border-radius: var(--radius-sm);
		font-size: 0.9rem;
		line-height: 1.5;
	}
</style>
