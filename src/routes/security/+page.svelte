<script lang="ts">
	import ArticleContents from '$lib/components/blogs/ArticleContents.svelte';
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import TableScroll from '$lib/components/blogs/TableScroll.svelte';
	import { SECURITY_PAGE, SECURITY_PAGE_SECTIONS, SECURITY_PAGE_UPDATED } from '$lib/landing/security';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const schema = $derived({
		'@context': 'https://schema.org',
		'@type': 'WebPage',
		name: SECURITY_PAGE.title,
		url: new URL(SECURITY_PAGE.path, data.siteOrigin).href,
		description: SECURITY_PAGE.description,
		dateModified: SECURITY_PAGE_UPDATED.iso,
		inLanguage: 'en'
	});
</script>

<BlogMeta {...SECURITY_PAGE} origin={data.siteOrigin} {schema} />

<nav class="breadcrumbs" aria-label="Breadcrumb">
	<ol><li><a href="/">Home</a></li><li aria-current="page">Security and data access</li></ol>
</nav>
<article class="blog-article">
	<h1>Moderaty security and data access</h1>
	<p class="updated">Last updated <time datetime={SECURITY_PAGE_UPDATED.iso}>{SECURITY_PAGE_UPDATED.label}</time></p>
	<p>Moderaty needs access to your YouTube channel to moderate its comments. This page lists what you grant, what Moderaty does with it, what we store, and how you take the access back.</p>

	<ArticleContents headings={SECURITY_PAGE_SECTIONS} />

	<h2 id="connect" tabindex="-1">Connect your YouTube channel to Moderaty</h2>
	<p>Signing in and connecting a channel are two separate steps. Signing in shares your name, email address and Google account ID. It gives Moderaty no access to YouTube.</p>
	<ol>
		<li><a href="/login">Sign in to Moderaty</a> with Google.</li>
		<li>On the <strong>Dashboard</strong>, click <strong>Connect YouTube channel</strong>. You need to be an owner or admin of your Moderaty team.</li>
		<li>On Google's screen, pick the account that owns the channel and review the YouTube permission.</li>
		<li>If that account has several channels, choose one and click <strong>Connect selected channel</strong>.</li>
	</ol>
	<p>You approve access on Google's site, so Moderaty never sees your Google password. A channel can belong to one Moderaty team at a time.</p>

	<h2 id="youtube-permission" tabindex="-1">What the YouTube permission covers</h2>
	<p>Moderaty asks for one YouTube permission, <code>youtube.force-ssl</code>. Google describes it as access to see, edit and permanently delete your YouTube videos, ratings, comments and captions. That is broader than what Moderaty uses. The table shows the difference.</p>
	<TableScroll captionId="permission-caption">
		<table>
			<caption id="permission-caption">What Google's permission allows and what Moderaty does</caption>
			<thead><tr><th scope="col">Area</th><th scope="col">The permission allows</th><th scope="col">What Moderaty does</th></tr></thead>
			<tbody>
				<tr><th scope="row">Comments</th><td>See, edit and delete</td><td>Reads comments and replies. Holds, rejects, approves or deletes them, and bans authors, based on your rules, your settings and your team's decisions.</td></tr>
				<tr><th scope="row">Videos</th><td>See, edit and delete</td><td>Reads titles and descriptions for context when AI checks a comment. Never edits or deletes a video.</td></tr>
				<tr><th scope="row">Ratings and captions</th><td>See, edit and delete</td><td>Nothing</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>Moderaty also reads your channel's name and ID so it can list the channel. It doesn't post comments or replies as you. Google lists every permission on its <a href="https://developers.google.com/identity/protocols/oauth2/scopes" target="_blank" rel="noopener">OAuth scopes page</a>.</p>
	<p>Deleting a comment is permanent. Moderaty can't restore it and neither can you.</p>

	<h2 id="stored-data" tabindex="-1">What Moderaty stores</h2>
	<TableScroll captionId="stored-caption">
		<table>
			<caption id="stored-caption">Channel and account data Moderaty stores</caption>
			<thead><tr><th scope="col">Data</th><th scope="col">How long we keep it</th></tr></thead>
			<tbody>
				<tr><th scope="row">Your name, email address and Google account ID</th><td>Until you delete your account. We keep the record of the terms you accepted, and erase the email in it after 10 years.</td></tr>
				<tr><th scope="row">The Google refresh token that keeps your channel connected</th><td>Until you disconnect the channel or its team is deleted. Stored encrypted.</td></tr>
				<tr><th scope="row">Comment text, up to 500 characters, with its YouTube comment ID and the moderation decision</th><td>Until you disconnect the channel or its team is deleted</td></tr>
				<tr><th scope="row">The commenter's handle</th><td>30 days, or sooner if you click <strong>Erase handles now</strong> in the channel's Audit log</td></tr>
				<tr><th scope="row">Your rules, protected handles and settings</th><td>Until you remove them or disconnect the channel</td></tr>
				<tr><th scope="row">Your OpenAI key, on the Lifetime plan</th><td>Until an owner removes it or the team is deleted. Stored encrypted and never shown again.</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>Moderaty checks a commenter's display name and channel ID in memory and doesn't store them, unless you type a channel ID into a rule yourself. The <a href="/privacy">Privacy Policy</a> covers billing, support and log data.</p>

	<h2 id="shared-data" tabindex="-1">Where comment text goes</h2>
	<p>When AI scoring runs, Moderaty sends the comment's text to OpenAI. Some checks also send the video's title and description. A comment that a rule or a protected handle decides skips AI scoring. The feedback digest is off until an owner turns it on, and it sends comment text to OpenAI too.</p>
	<p>We don't train AI models on your comments and we don't sell personal data. Stripe handles card payments, so we never see or store your full card number. The Privacy Policy lists our service providers, and the <a href="/dpa">Data Processing Agreement</a> sets out how we process comments on your behalf.</p>

	<h2 id="controls" tabindex="-1">How we protect access</h2>
	<ul>
		<li><strong>Encrypted credentials:</strong> We encrypt your Google refresh token and your OpenAI key with AES-256-GCM before we store them.</li>
		<li><strong>Separate teams:</strong> Moderaty checks your team on every channel request. Someone outside the team gets a "not found" page.</li>
		<li><strong>Protected sessions:</strong> Your session cookie is hidden from scripts on the page and travels over HTTPS only. It expires after 30 days without use.</li>
		<li><strong>HTTPS:</strong> We tell browsers to use HTTPS for every visit, and we block other sites from loading Moderaty inside a frame.</li>
		<li><strong>An audit log:</strong> Each channel has a log of what happened to each comment Moderaty checked, and why.</li>
	</ul>

	<h2 id="team-roles" tabindex="-1">Who on your team can do what</h2>
	<TableScroll captionId="roles-caption">
		<table>
			<caption id="roles-caption">Moderaty team permissions by role</caption>
			<thead><tr><th scope="col">Action</th><th scope="col">Member</th><th scope="col">Admin</th><th scope="col">Owner</th></tr></thead>
			<tbody>
				<tr><th scope="row">Review comments, manage rules and read the audit log</th><td>Yes</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Erase stored commenter handles</th><td>Yes</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Connect or disconnect a channel</th><td>No</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Invite members and admins</th><td>No</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Change roles, billing and the Lifetime OpenAI key</th><td>No</td><td>No</td><td>Yes</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>Teammates use their own Google sign-in. You don't share your Google password or your YouTube Studio access with them.</p>

	<h2 id="disconnect" tabindex="-1">Disconnect and erase</h2>
	<h3>Disconnect a channel in Moderaty</h3>
	<ol>
		<li>Open the channel and go to <strong>Overview</strong>.</li>
		<li>Open <strong>Danger zone — disconnect channel</strong>.</li>
		<li>Tick the box and click <strong>Disconnect channel</strong>.</li>
	</ol>
	<p>Moderaty asks Google to revoke its access and erases the channel's token, rules, comments and moderation history right away. You can't restore them.</p>
	<h3>Remove access from your Google Account</h3>
	<ol>
		<li>Open <a href="https://myaccount.google.com/linkedapps" target="_blank" rel="noopener">Linked apps</a> in your Google Account.</li>
		<li>Select Moderaty, then <strong>See details</strong>.</li>
		<li>Select <strong>Remove access</strong> and confirm.</li>
	</ol>
	<p>Moderaty can then no longer read or moderate your channel. The records already in Moderaty stay until you disconnect the channel there. Google explains these steps in its <a href="https://support.google.com/accounts/answer/13533235" target="_blank" rel="noopener">linked apps help page</a>.</p>
	<h3>Delete your account</h3>
	<p>Delete your account from the <strong>Account</strong> page. It's immediate and permanent. Channels in a team you share stay with that team, and Moderaty erases the access you gave it to them.</p>

	<h2 id="questions" tabindex="-1">Questions</h2>
	<p>Ask us through the <a href="/contact">contact page</a>. To try moderation rules before you connect anything, use the <a href="/tools/youtube-comment-rule-tester/">comment rule tester</a>.</p>
</article>

<style>
	.updated { font-size: 15px; color: var(--text-2); }
	h3 { margin: 32px 0 12px; font-size: 20px; line-height: 1.3; }
</style>
