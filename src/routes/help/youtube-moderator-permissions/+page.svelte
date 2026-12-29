<script lang="ts">
	import ArticleByline from '$lib/components/blogs/ArticleByline.svelte';
	import ArticleContents from '$lib/components/blogs/ArticleContents.svelte';
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import TableScroll from '$lib/components/blogs/TableScroll.svelte';
	import { BLOG_AUTHOR } from '$lib/blogs/author';
	import {
		MODERATOR_PERMISSIONS_GUIDE,
		MODERATOR_PERMISSIONS_GUIDE_EDITION,
		MODERATOR_PERMISSIONS_GUIDE_SECTIONS,
		MODERATOR_PERMISSIONS_SOURCES
	} from '$lib/blogs/moderator-permissions-guide';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

{#snippet source(entry: { label: string; href: string })}<a href={entry.href} target="_blank" rel="noopener">{entry.label}</a>{/snippet}

<BlogMeta {...MODERATOR_PERMISSIONS_GUIDE} origin={data.siteOrigin} article />

<nav class="breadcrumbs" aria-label="Breadcrumb">
	<ol><li><a href="/">Home</a></li><li><a href="/guides/">Guides</a></li><li aria-current="page">YouTube moderator permissions</li></ol>
</nav>
<article class="blog-article">
	<h1>{MODERATOR_PERMISSIONS_GUIDE.title}</h1>
	<ArticleByline authorHref="#about-the-author" {...MODERATOR_PERMISSIONS_GUIDE_EDITION} />

	<p>You handed your moderator the hammer and the troll is still talking. Your moderator should be able to fix that: YouTube says owners, managing moderators and standard moderators can all hide a user.</p>
	<p>If the option is missing, start with where they're looking, which account they're using, and whether they're on your moderator list. The tables further down show who can do what.</p>
	<ArticleContents headings={MODERATOR_PERMISSIONS_GUIDE_SECTIONS} />

	<h2 id="fix-it" tabindex="-1">Check these six things</h2>
	<ol>
		<li><strong>Use the video's watch page.</strong> Comment moderators don't have access to your channel in YouTube Studio, so they can't open its Hidden users box. They hide people from the comment itself.</li>
		<li><strong>Try the YouTube app on a phone.</strong> YouTube's table of moderator actions is on the phone versions of its help page. Your moderator opens the video, taps <strong>More</strong> beside the comment, and looks for the option to hide the user.</li>
		<li><strong>Check the account.</strong> You add a moderator by channel URL. If your moderator has several channels, they need to use the one you added.</li>
		<li><strong>Check your moderator list.</strong> In YouTube Studio, go to <strong>Settings</strong>, then <strong>Community moderation</strong>, then <strong>User management</strong>. Look for their channel under Standard moderators or Managing moderators. If it's missing, paste the channel URL and click <strong>Save</strong>. YouTube doesn't notify them, so tell them yourself.</li>
		<li><strong>Check who they're trying to hide.</strong> YouTube's {@render source(MODERATOR_PERMISSIONS_SOURCES.api)} says a moderator can't ban the channel owner, a comment manager or another moderator through its API. You'll need to handle those accounts yourself.</li>
		<li><strong>Check whether it already worked.</strong> YouTube doesn't hide past activity from a hidden user's associated accounts, so old comments can make it look like nothing happened. Look at your Hidden users list to confirm.</li>
	</ol>

	<h2 id="comment-permissions" tabindex="-1">Video comment permissions</h2>
	<p>This is YouTube's own list, from {@render source(MODERATOR_PERMISSIONS_SOURCES.comments)}:</p>
	<TableScroll captionId="comment-permissions-caption">
		<table>
			<caption id="comment-permissions-caption">Who can do what with video comments</caption>
			<thead><tr><th scope="col">Action</th><th scope="col">Owner</th><th scope="col">Managing moderator</th><th scope="col">Standard moderator</th></tr></thead>
			<tbody>
				<tr><th scope="row">Hide or unhide a user</th><td>Yes</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Take down a comment</th><td>Delete</td><td>Hold</td><td>Hold</td></tr>
				<tr><th scope="row">Report a comment</th><td>Yes</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Pin or unpin a comment</th><td>Yes</td><td>No</td><td>No</td></tr>
				<tr><th scope="row">Add or remove approved users</th><td>Yes</td><td>Yes</td><td>No</td></tr>
				<tr><th scope="row">Add or remove standard moderators</th><td>Yes</td><td>Yes</td><td>No</td></tr>
				<tr><th scope="row">Add or remove managing moderators</th><td>Yes</td><td>No</td><td>No</td></tr>
				<tr><th scope="row">Change comment settings, blocked words and link blocking</th><td>Yes</td><td>Yes</td><td>No</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>YouTube leaves this table off {@render source(MODERATOR_PERMISSIONS_SOURCES.commentsDesktop)}. That page says both types of moderator can hold comments for your review, and that moderators don't have access to your channel in Studio.</p>

	<h2 id="live-chat-permissions" tabindex="-1">Live chat permissions</h2>
	<p>Live chat has its own moderation tools. YouTube describes them in {@render source(MODERATOR_PERMISSIONS_SOURCES.liveChat)} and {@render source(MODERATOR_PERMISSIONS_SOURCES.liveChatTools)}.</p>
	<TableScroll captionId="live-chat-permissions-caption">
		<table>
			<caption id="live-chat-permissions-caption">Who can do what in live chat</caption>
			<thead><tr><th scope="col">Action</th><th scope="col">Owner</th><th scope="col">Managing moderator</th><th scope="col">Standard moderator</th></tr></thead>
			<tbody>
				<tr><th scope="row">Hide a user</th><td>Yes</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Delete a message</th><td>Yes</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Put a user on timeout</th><td>Yes</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">See a user's channel activity</th><td>Yes</td><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Change automatic moderation settings</th><td>Yes</td><td>Yes</td><td>No</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>To hide someone from live chat, find their message in the chat feed, click <strong>More</strong>, then <strong>Hide user</strong>. That hides their chat messages and their video comments. A timeout is the lighter option: it lasts from 10 seconds to 24 hours.</p>

	<h2 id="channel-roles" tabindex="-1">Channel roles aren't moderators</h2>
	<p>YouTube has a second system called {@render source(MODERATOR_PERMISSIONS_SOURCES.channelPermissions)}. It gives people access to your channel in YouTube Studio. Adding someone as an Editor doesn't put them on your moderator list, and adding a moderator doesn't let them into Studio.</p>
	<TableScroll captionId="channel-roles-caption">
		<table>
			<caption id="channel-roles-caption">Channel roles and moderation</caption>
			<thead><tr><th scope="col">Channel role</th><th scope="col">Moderate chat in Live Control Room</th><th scope="col">Hide a user from comments</th></tr></thead>
			<tbody>
				<tr><th scope="row">Owner</th><td>Yes</td><td>Yes</td></tr>
				<tr><th scope="row">Manager</th><td>Yes</td><td>YouTube doesn't say</td></tr>
				<tr><th scope="row">Editor</th><td>Yes</td><td>YouTube doesn't say</td></tr>
				<tr><th scope="row">Editor (Limited)</th><td>Yes</td><td>YouTube doesn't say</td></tr>
				<tr><th scope="row">Subtitle Editor</th><td>No</td><td>YouTube doesn't say</td></tr>
				<tr><th scope="row">Viewer</th><td>No</td><td>YouTube doesn't say</td></tr>
				<tr><th scope="row">Viewer (Limited)</th><td>No</td><td>YouTube doesn't say</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>If the job is hiding trolls, my rule is to add the person as a comment moderator. Their access stays small, and YouTube documents that they can do it.</p>

	<h2 id="what-hiding-does" tabindex="-1">What hiding a user does</h2>
	<p>YouTube covers this in {@render source(MODERATOR_PERMISSIONS_SOURCES.hide)}:</p>
	<ul>
		<li>Viewers stop seeing the person's comments, live chat messages and Community posts on your channel.</li>
		<li>The person can't make clips from your videos and live streams.</li>
		<li>It applies to their associated accounts too, but past activity from those accounts isn't hidden.</li>
		<li>YouTube doesn't tell them.</li>
		<li>Their past comments stop showing on your Comments page in Studio.</li>
	</ul>

	<h2 id="owner-hide" tabindex="-1">Hide the user yourself</h2>
	<p>You don't have to wait for your moderator. As the owner:</p>
	<ol>
		<li>Copy the URL of the person's channel from their channel homepage.</li>
		<li>In YouTube Studio, go to <strong>Settings</strong>, then <strong>Community moderation</strong>, then <strong>User management</strong>.</li>
		<li>Under <strong>Automated Filters</strong>, paste the URL into the <strong>Hidden users</strong> box.</li>
		<li>Click <strong>Save</strong>.</li>
	</ol>
	<p>To undo it, click <strong>Remove</strong> next to their name in the same box and save. Meanwhile, your moderator can hold each comment, which keeps it from viewers until you approve it.</p>

	<h2 id="get-support" tabindex="-1">Still stuck? Get support</h2>
	<p>Remove the moderator, save, add them again, and ask them to reload the video. If the option is still missing, post in the {@render source(MODERATOR_PERMISSIONS_SOURCES.community)} forum. Include:</p>
	<ul>
		<li>Whether they're a standard or managing moderator</li>
		<li>Whether the problem is in video comments or live chat</li>
		<li>The device, and whether they use the app or a browser</li>
		<li>A screenshot of the menu they see beside the comment</li>
	</ul>
	<p>The forum is public, so leave out email addresses and crop other people out of the screenshot.</p>

	<h2 id="moderaty" tabindex="-1">Where Moderaty fits</h2>
	<p>Moderaty is the comment moderation tool I built. It works on video comments, and on replies if you turn those on. It doesn't cover live chat, so keep YouTube's own moderators there.</p>
	<p>You connect the channel once, then invite teammates to Moderaty. They can review held comments and write rules without being YouTube moderators. A blocked-user rule can hold, reject or delete a person's comments, or ban them from your channel. Try one in the free <a href="/tools/youtube-comment-rule-tester/">comment rule tester</a>, or read what Moderaty can access on the <a href="/security/">security page</a>.</p>
	<p>To decide when hiding someone is the right call, see my <a href="/guides/youtube-comment-moderation/">YouTube comment moderation guide</a>.</p>

	<h2 id="about-the-author" tabindex="-1">About the author</h2>
	<p>{BLOG_AUTHOR.bio}</p>
</article>
