<script lang="ts">
	import { OPENAI_KEY_GUIDE } from '$lib/blogs/openai-key-guide';
	import { enhance } from '$app/forms';
	import EmptyState from '$lib/EmptyState.svelte';

	let { data, form } = $props();

	const isOwner = $derived(data.user?.orgRole === 'owner');
	const isAdminUp = $derived(data.user?.orgRole === 'owner' || data.user?.orgRole === 'admin');
</script>

<svelte:head>
	<title>Moderaty — Team</title>
</svelte:head>

<h1>Team</h1>
<p class="page-sub">
	{data.user?.orgName} — your role: <span class="badge neutral">{data.user?.orgRole}</span>
</p>

{#if form?.error}
	<p class="error-box" role="alert">{form.error}</p>
{/if}

{#if isAdminUp}
	<div class="card">
		<h2 style="margin-top:0">Rename team</h2>
		<form class="line" method="POST" action="?/rename" use:enhance>
			<label for="team-name">Team name</label>
			<input id="team-name" type="text" name="name" value={data.user?.orgName} maxlength="80" required />
			<button class="btn secondary small" type="submit">Rename team</button>
		</form>
	</div>
{/if}

{#if isOwner && (data.openAiKeyEligible || data.hasOpenAiKey)}
	<div class="card">
		<h2 style="margin-top:0">OpenAI key</h2>
		{#if data.hasOpenAiKey}
			<p class="muted">
				A team OpenAI key is saved — AI scoring runs on it.
			</p>
			<form method="POST" action="?/clearOpenAiKey" use:enhance>
				<button class="btn danger small" type="submit">Remove the saved OpenAI key</button>
			</form>
		{:else if data.openAiKeyEligible}
			<!-- Lifetime-plan requirement: the set form renders only while the
			org is eligible; the saved state above stays visible regardless so a
			stored key never becomes an unremovable invisible credential. -->
			<p class="muted">
				The lifetime plan scores comments on your own OpenAI key — scoring cannot run
				without it. The key is validated with OpenAI before it is saved, stored
				encrypted, and never shown again.
				<a href={OPENAI_KEY_GUIDE.path}>How to get and add your key</a>.
			</p>
			<form class="line" method="POST" action="?/setOpenAiKey" use:enhance>
				<label for="openai-key">OpenAI API key (starts with sk-)</label>
				<input id="openai-key" type="password" name="openAiKey" maxlength="200" required />
				<button class="btn secondary small" type="submit">Save OpenAI key</button>
			</form>
		{/if}
	</div>
{/if}

<div class="card">
	<h2 style="margin-top:0">Members</h2>
	<table class="stack-table members">
		<thead>
			<tr><th>Name</th><th>Role</th><th>Actions</th></tr>
		</thead>
		<tbody>
			{#each data.members as member (member.userId)}
				<tr>
					<td class="self-named" data-label="Name">
						{member.displayName}
						{#if member.isYou}<span class="badge ok">You</span>{/if}
					</td>
					<td class="self-named" data-label="Role"><span class="badge neutral">{member.role}</span></td>
					<td class="self-named" data-label="Actions">
						<div class="member-actions">
							{#if isOwner && !member.isYou}
								<form method="POST" action="?/setRole" use:enhance>
									<input type="hidden" name="userId" value={member.userId} />
									<label for="role-{member.userId}">Role for {member.displayName}</label>
									<select id="role-{member.userId}" name="role">
										<option value="owner" selected={member.role === 'owner'}>owner</option>
										<option value="admin" selected={member.role === 'admin'}>admin</option>
										<option value="member" selected={member.role === 'member'}>member</option>
									</select>
									<button class="btn secondary small" type="submit">Change role for {member.displayName}</button>
								</form>
							{/if}
							{#if !member.isYou && member.role !== 'owner' && (isOwner || (data.user?.orgRole === 'admin' && member.role === 'member'))}
								<form method="POST" action="?/remove" use:enhance>
									<input type="hidden" name="userId" value={member.userId} />
									<button class="btn secondary small" type="submit">Remove {member.displayName} from team</button>
								</form>
							{/if}
						</div>
					</td>
				</tr>
			{/each}
		</tbody>
	</table>
</div>

{#if isAdminUp}
	<div class="card">
		<h2 style="margin-top:0">Invite a teammate</h2>
		<form class="line" method="POST" action="?/invite" use:enhance>
			<label for="invite-role">Role for invite</label>
			<select id="invite-role" name="role">
				<option value="member" selected>member</option>
				<option value="admin">admin</option>
			</select>
			<button class="btn secondary small" type="submit">Create invite link</button>
		</form>
		{#if form?.inviteToken}
			<label class="invite-label" for="invite-url">Invite link (works once, expires in 7 days)</label>
			<input id="invite-url" type="text" readonly value="{data.inviteBase}{form.inviteToken}" />
		{/if}
		<h3>Open invite links</h3>
		{#each data.invites as invite (invite.token)}
			{@const expires = new Date(invite.expiresAt).toLocaleDateString()}
			<p>
				<span class="badge neutral">{invite.role}</span>
				<span class="muted">expires {expires}</span>
			</p>
			<form method="POST" action="?/revokeInvite" use:enhance>
				<input type="hidden" name="token" value={invite.token} />
				<button class="btn secondary small" type="submit">Revoke the {invite.role} invite link expiring {expires}</button>
			</form>
		{:else}
			<EmptyState title="No open invite links" />
		{/each}
	</div>
{/if}

<div class="card">
	<h2 style="margin-top:0">Create another team</h2>
	<form class="line" method="POST" action="?/createTeam" use:enhance>
		<label for="new-team-name">New team name</label>
		<input id="new-team-name" type="text" name="name" maxlength="80" required />
		<button class="btn secondary small" type="submit">Create team</button>
	</form>
</div>

<div class="card">
	<h2 style="margin-top:0">Leave team</h2>
	<p class="muted">Owners must promote a teammate before leaving.</p>
	<form method="POST" action="?/leave" use:enhance>
		<button class="btn danger" type="submit">Leave team</button>
	</form>
</div>

<style>
	/* Label on top, field and button on one line under it. */
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.line > :global(label) {
		flex-basis: 100%;
		font-size: 14px;
		color: var(--text-2);
	}
	.line input {
		flex: 0 1 360px;
		min-width: 0;
	}
	td {
		vertical-align: middle;
	}
	.member-actions,
	.member-actions form {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.member-actions label {
		font-size: 13px;
		color: var(--text-2);
	}
	/* Phones: name and role share a line, the controls sit under them. */
	@media (max-width: 760px) {
		.members td:nth-child(-n + 2) {
			display: inline-block;
			width: auto;
			margin-right: 8px;
		}
	}
	.invite-label {
		display: block;
		margin-top: 16px;
		font-size: 14px;
		color: var(--text-2);
	}
	#invite-url {
		display: block;
		width: 100%;
		margin-top: 4px;
	}
</style>
