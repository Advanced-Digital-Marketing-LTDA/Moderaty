<script lang="ts">
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import TableScroll from '$lib/components/blogs/TableScroll.svelte';
	import ArticleByline from '$lib/components/blogs/ArticleByline.svelte';
	import ArticleContents from '$lib/components/blogs/ArticleContents.svelte';
	import { BLOG_AUTHOR } from '$lib/blogs/author';
	import { COMMENT_SETTINGS_GUIDE, COMMENT_SETTINGS_GUIDE_EDITION, COMMENT_SETTINGS_GUIDE_SECTIONS } from '$lib/blogs/comment-settings-guide';
	import type { PageData } from './$types';
	let { data }: { data: PageData } = $props();
</script>

<BlogMeta {...COMMENT_SETTINGS_GUIDE} origin={data.siteOrigin} article />

<nav class="breadcrumbs" aria-label="Breadcrumb">
	<ol><li><a href="/">Home</a></li><li><a href="/guides/">Guides</a></li><li aria-current="page">YouTube comment settings</li></ol>
</nav>
<article class="blog-article">
	<h1>{COMMENT_SETTINGS_GUIDE.title}</h1>
	<ArticleByline authorHref="#about-the-author" {...COMMENT_SETTINGS_GUIDE_EDITION} />

	<h2 id="summary" tabindex="-1">Summary</h2>
	<p>YouTube offers four video-comment moderation settings. Viewer posts in your YouTube Community use separate controls from video comments and comments under posts.</p>

	<h2 id="key-takeaways" tabindex="-1">Key takeaways</h2>
	<ul aria-label="Key takeaways">
		<li><strong>Basic</strong> holds comments YouTube’s moderation system identifies as potentially inappropriate. <strong>Strict</strong> holds a broader range. YouTube says its AI may not always get the decision right.</li>
		<li><strong>Hold all</strong> sends every comment to review. <strong>None</strong> means this moderation setting does not hold comments; it does not turn comments off.</li>
		<li>A channel default applies to new uploads; changing it does not change settings on existing videos. Check the individual video when you need to change an existing setting.</li>
		<li>Viewer posts in your Community use <strong>None, Basic, or Hold all</strong>, not Strict; these are not video comments or comments under posts.</li>
		<li>Held comments stay private unless approved and are kept for up to 60 days.</li>
	</ul>
	<ArticleContents headings={COMMENT_SETTINGS_GUIDE_SECTIONS} />

	<h2 id="video-settings" tabindex="-1">Choose a comment setting for videos</h2>
	<p>YouTube’s video-comment controls offer four moderation choices. The setting changes how much content waits in the Held queue, so choose based on the review workload you can manage. <a href="https://support.google.com/youtube/answer/9483359?hl=en" target="_blank" rel="noopener">Learn about YouTube comment settings</a>. The trade-offs below describe documented behavior, not measured accuracy or workload estimates.</p>
	<TableScroll captionId="video-settings-caption">
		<table>
			<caption id="video-settings-caption">YouTube comment settings for videos</caption>
			<thead><tr><th scope="col">Setting</th><th scope="col">What YouTube says it does</th><th scope="col">Review trade-off</th></tr></thead>
			<tbody>
				<tr><th scope="row">None (don’t hold any)</th><td>Does not hold comments for review through this setting.</td><td>Fewest comments are queued by this control. Other controls, such as blocked words or links, can still affect content.</td></tr>
				<tr><th scope="row">Basic</th><td>Holds comments YouTube’s moderation system identifies as potentially inappropriate.</td><td>Some comments wait for review; a comment may be held or missed incorrectly.</td></tr>
				<tr><th scope="row">Strict</th><td>Holds a broader range of potentially inappropriate comments than Basic.</td><td>More comments may need review than with Basic. YouTube says its AI may not always get it right.</td></tr>
				<tr><th scope="row">Hold all</th><td>Holds all comments for review.</td><td>Every comment must be reviewed before it appears publicly.</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>Basic and Strict use AI, which YouTube says may miss or misclassify comments. <strong>None is not Off:</strong> None holds no comments through that filter while comments remain on. Pause stops new comments but keeps existing ones; Off prevents new comments and hides existing ones until re-enabled.</p>

	<h2 id="defaults" tabindex="-1">Defaults, existing videos, and future comments</h2>
	<p>YouTube says the default comment setting applies to new video uploads. Changing that default does <strong>not</strong> change the setting on existing videos. You can also change a comment setting for an individual video after upload. The <a href="https://support.google.com/youtube/answer/9483359?hl=en" target="_blank" rel="noopener">comment-settings FAQ</a> says changes to channel-level or video-level settings, blocked words, hidden users, and blocked links apply to future comments; existing comments are affected only if you turn off comments on a video or hide a user.</p>
	<p>These settings are forward-looking. If an older video needs different handling, open its video-level settings; changing the default will not change that upload’s setting.</p>
	<p>Blocked-word and link controls are separate from Basic, Strict, and Hold all. YouTube says blocked words and link blocking apply across all videos and the channel homepage, not to one video only. Comments containing or closely matching a blocked term may be held for up to 60 days; comments from approved users bypass those filters. Link text holds comments with URLs, except links from you, moderators, or approved users. The same configured words and links apply to viewer posts in your Community; Link text can hold viewer posts containing URLs or hashtags. <a href="https://support.google.com/youtube/answer/16622701?hl=en" target="_blank" rel="noopener">YouTube’s channel moderation settings</a> describe these controls, and <a href="https://support.google.com/youtube/answer/15739725?hl=en" target="_blank" rel="noopener">Community moderation guidance</a> confirms that configured comment words and links also apply to Community posts.</p>
	<h2 id="blocked-words" tabindex="-1">How to choose and manage YouTube blocked words</h2>
	<p>Your blocked-word list is a tripwire. Put it on the path the spam takes.</p>
	<p>YouTube’s blocked words hold comments that contain words or phrases you choose. The list works apart from the None, Basic, Strict, and Hold all setting, so it still holds matching comments on a video set to None. Link text, on the same settings tab, does the same job for URLs and hashtags. <a href="https://support.google.com/youtube/answer/9483359?hl=en" target="_blank" rel="noopener">Learn about comment settings</a>.</p>
	<h3>How YouTube matches blocked words</h3>
	<p>YouTube holds a comment when it contains a blocked term or closely matches one. One entry can catch more than the exact spelling you typed. A held comment waits in <strong>Comments &gt; Held</strong> for up to 60 days and stays out of public view unless you approve it. Viewers see nothing: YouTube’s help for commenters says a comment with a blocked word or phrase doesn’t show.</p>
	<TableScroll captionId="blocked-words-caption">
		<table>
			<caption id="blocked-words-caption">Blocked words and Link text in YouTube Studio</caption>
			<thead><tr><th scope="col">Control</th><th scope="col">What YouTube holds</th><th scope="col">Who skips the filter</th><th scope="col">Where you review it</th></tr></thead>
			<tbody>
				<tr><th scope="row">Blocked words</th><td>Comments that contain or closely match a word or phrase on your list. Matching live chat messages are blocked.</td><td>Approved users</td><td><strong>Comments &gt; Held</strong>, up to 60 days</td></tr>
				<tr><th scope="row">Link text</th><td>Comments and viewer posts that contain URLs or hashtags</td><td>For comments with links: you, your moderators, and approved users</td><td><strong>Comments &gt; Held</strong>, up to 60 days</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>Your list also applies to viewer posts in your Community. YouTube blocks the same words and links there. <a href="https://support.google.com/youtube/answer/15739725?hl=en" target="_blank" rel="noopener">Moderate your Community</a>.</p>
	<h3>Where the list lives and what it covers</h3>
	<p>On a computer, open YouTube Studio and go to <strong>Settings &gt; Community moderation &gt; Content controls</strong>. Type words and phrases into <strong>Blocked words</strong>, separated by commas, and click <strong>Save</strong>. The <strong>Link text</strong> toggle sits on the same tab. <a href="https://support.google.com/youtube/answer/16622701?co=GENIE.Platform%3DDesktop&amp;hl=en" target="_blank" rel="noopener">Manage your channel’s moderation settings</a>.</p>
	<p>The list covers your whole channel. YouTube applies blocked words and link blocking to every video and to your channel homepage, and you can’t limit a term to one video. For one video, change that video’s comment setting.</p>
	<p>New terms only affect future comments. A comment that went public before you added the term stays public, so remove it by hand from the Published tab.</p>
	<h3>Pick terms you have seen on your channel</h3>
	<p>Build the list from comments that already reached you. A big imported list can hold ordinary discussion, and close matching makes every entry a little wider than it looks.</p>
	<p>Before you add a phrase, write down two comments: one you want held and one with the same words that you would keep. The second comment shows you what the term will cost. A blocked word matches text, so it can’t tell a scam pitch from a viewer warning others about the scam.</p>
	<TableScroll captionId="blocked-word-examples-caption">
		<table>
			<caption id="blocked-word-examples-caption">Fictional examples: one term, two comments</caption>
			<thead><tr><th scope="col">Term</th><th scope="col">Comment you want held</th><th scope="col">Comment you would keep</th></tr></thead>
			<tbody>
				<tr><th scope="row">guaranteed returns</th><td>“Message me for guaranteed returns.”</td><td>“Guaranteed returns is a scam line. Don’t message that account.”</td></tr>
				<tr><th scope="row">telegram</th><td>“Text me on Telegram to claim your prize.”</td><td>“Does the course have a Telegram group?”</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>If a term would hold too many comments like the right-hand column, try a longer phrase instead. For link-based scams, see <a href="/blogs/how-to-stop-spam-and-scam-comments-on-youtube/#suspicious-links">how to handle suspicious links</a>.</p>
	<h3>Review comments held by mistake</h3>
	<p>Open <strong>Comments &gt; Held</strong> after you add a term and approve the comments that belong in public. Held also contains comments from your Basic or Strict setting and comments labeled <strong>Likely spam</strong>, so read the reason before you decide. The <a href="/guides/comment-review-routine/#held-first">comment review routine</a> starts with this tab.</p>
	<p>When the same trusted viewer keeps getting caught, approve their comment, then find it on the <strong>Published</strong> tab, open <strong>More</strong>, and choose <strong>Always approve comments from this user</strong>. YouTube then publishes their future comments without checking them against blocked words, blocked links, or the potentially inappropriate filter. <a href="https://support.google.com/youtube/answer/15535966?co=GENIE.Platform%3DDesktop&amp;hl=en" target="_blank" rel="noopener">Moderate comments</a>.</p>
	<p>YouTube keeps held comments for up to 60 days, so get to them before then.</p>
	<h3>Prune the list</h3>
	<p>Keep a private note for each term with the phrase, the date you added it, and the reason. Leave viewer names and copied comments out of it.</p>
	<p>Every few weeks, read the note against your Held tab. If you approve most of what a term holds, swap it for a longer phrase or delete it. Delete terms tied to a spam run that has ended. For more on keeping good comments public, see <a href="/blogs/how-to-stop-spam-and-scam-comments-on-youtube/#false-positives">how to protect legitimate comments</a>.</p>

	<h2 id="viewer-posts" tabindex="-1">Viewer posts in your Community use separate moderation settings</h2>
	<p>This section is about <strong>viewer posts in your YouTube Community</strong>, not comments on videos or comments under posts. YouTube’s <a href="https://support.google.com/youtube/answer/15739725?hl=en" target="_blank" rel="noopener">Community-post guidance</a> lists <strong>None, Basic, and Hold all</strong> for viewer posts. It does not list Strict for this control.</p>
	<TableScroll captionId="viewer-posts-caption">
		<table>
			<caption id="viewer-posts-caption">Viewer-post settings in YouTube Community</caption>
			<thead><tr><th scope="col">Viewer-post setting (YouTube Community feature)</th><th scope="col">Practical effect</th></tr></thead>
			<tbody>
				<tr><th scope="row">None</th><td>Does not hold viewer posts for review through this setting.</td></tr>
				<tr><th scope="row">Basic</th><td>Holds viewer posts identified as potentially inappropriate for review.</td></tr>
				<tr><th scope="row">Hold all</th><td>Holds every viewer post for review.</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>If you turn off your Community, YouTube says existing posts are hidden; turning it back on makes them visible again. Check the viewer-post controls directly rather than assuming the video-comment setting carries over.</p>
	<p>Video comments and viewer posts have separate Held queues: <strong>Comments &gt; Held</strong> for comments and <strong>Community &gt; Viewer posts &gt; Held</strong> for viewer posts.</p>

	<h2 id="held-comments" tabindex="-1">What to check in comments held for review</h2>
	<p>Open YouTube Studio’s <strong>Held</strong> tab and read each comment in context. Comments held by a moderation setting or by blocked-word or link filters stay out of public view unless you approve them. YouTube keeps held comments for up to 60 days. <a href="https://support.google.com/youtube/answer/9483359?hl=en" target="_blank" rel="noopener">Learn about comment settings</a>.</p>
	<p>Treat the queue as a request to review, not a final ruling. YouTube says Basic and Strict moderation use AI and may not get every call right. Compare the wording with the surrounding conversation and your channel rules before you decide. For example, a viewer may repeat a phrase to criticize it rather than endorse it.</p>
	<p>From Held, you can approve a comment, remove it, or report it as spam or abuse. If you are unsure, leave it there and return before it expires. <a href="https://support.google.com/youtube/answer/15535966?hl=en" target="_blank" rel="noopener">Moderate comments</a>.</p>
	<h2 id="comments-not-showing" tabindex="-1">YouTube comments not showing? A creator checklist</h2>
	<p>A viewer says they commented. You can’t find it. Work down this list in order before you blame the algorithm.</p>
	<ol>
		<li><strong>Sort by Newest.</strong> YouTube tells viewers who can’t find their comment in Top comments to sort by Newest first. Top comments can leave out comments YouTube flags as potentially inappropriate, spam, or impersonation. You set a video’s sort in YouTube Studio under <strong>Content</strong>, the video’s <strong>Show more</strong>, then <strong>Comments and ratings &gt; Sort by</strong>.</li>
		<li><strong>Check Comments &gt; Held.</strong> YouTube holds potentially inappropriate comments for review by default, and <strong>Hold all</strong> holds every comment. A held comment stays private until you approve it, for up to 60 days. YouTube merged the old Likely spam tab into Held: comments reported as spam sit near the bottom of Held with a <strong>Likely spam</strong> label. See <a href="#held-comments">what to check in held comments</a>.</li>
		<li><strong>Check your blocked words and Link text.</strong> A comment that contains or closely matches a blocked term goes to Held. With Link text on, so does a comment with a URL or hashtag. Approve it from Held, then fix the term using <a href="#blocked-words">how to choose and manage blocked words</a>.</li>
		<li><strong>Check your hidden users.</strong> If you hid the viewer, their comments don’t show on your channel, and their past comments don’t appear on your Studio Comments page either. YouTube doesn’t tell them. Go to <strong>Settings &gt; Community moderation &gt; User management</strong>, find them in <strong>Hidden users</strong>, select <strong>Remove</strong>, and click <strong>Save</strong>. Their new comments will show. <a href="https://support.google.com/youtube/answer/9482361?hl=en" target="_blank" rel="noopener">Hide or unhide users</a>.</li>
		<li><strong>Check the video’s comment setting.</strong> Open the video in <strong>Content</strong>, select <strong>Show more</strong>, and look under <strong>Comments and ratings</strong>. <strong>Off</strong> stops comments and hides existing ones. <strong>Pause</strong> keeps existing comments and stops new ones. You may also have limited comments to subscribers and members, or set a minimum subscription time. Older videos keep their own setting, since your channel default only applies to new uploads.</li>
		<li><strong>Check the audience setting.</strong> YouTube always turns comments off on videos set as made for kids, and on every video when the whole channel is set that way. <a href="https://support.google.com/youtube/answer/9293636" target="_blank" rel="noopener">Learn why comments are turned off</a>.</li>
		<li><strong>Check whether YouTube turned comments off.</strong> YouTube may turn off comments to protect minors or for other safety reasons, even when the video follows its guidelines. Depending on the content, you may be able to turn them back on in the video’s settings. If the video features minors, YouTube suggests holding comments for review when you do.</li>
		<li><strong>Check whether the video is private.</strong> Comments aren’t available on private videos.</li>
		<li><strong>Find out whether the comment was removed.</strong> The person who posted it, the channel owner, or YouTube can remove a comment. YouTube’s systems remove comments that break the Community Guidelines and can treat these as spam: lots of comments in a short time, the same comment posted again and again, links, and heavy use of emoji or unusual characters. The viewer may get a notice that the comment was removed or that their commenting is paused for up to 24 hours. If they disagree, they can send YouTube feedback.</li>
	</ol>
	<p>Ask the viewer to open their <strong>Comment History</strong>. It lists their public comments. A comment YouTube removed for a policy violation, or one on a deleted video, won’t appear there. <a href="https://support.google.com/youtube/answer/13209064" target="_blank" rel="noopener">Learn about comments that aren’t showing or have been removed</a>.</p>

	<h2 id="choose" tabindex="-1">A practical way to choose</h2>
	<ol>
		<li>Start with the least restrictive setting that fits the channel’s moderation capacity and needs.</li>
		<li>Check the Held queue regularly. Review examples that were held and comments that appeared but should have been held.</li>
		<li>If unwanted comments still appear publicly, try a stricter setting or targeted filters. If too many suitable comments are held, try a less restrictive setting or narrow the blocked-word list.</li>
		<li>Review Community posts separately from video comments.</li>
		<li>Recheck the channel default and video-level settings after a change. YouTube can update its interface and behavior, so confirm the current controls in Studio.</li>
	</ol>
	<p>Review needs vary by channel; no setting guarantees results.</p>

	<h2 id="faq" tabindex="-1">Frequently asked questions</h2>
	<h3>Does Strict apply to viewer posts in my Community?</h3>
	<p>YouTube’s current guidance for viewer posts lists None, Basic, and Hold all. It does not list Strict for that control. Do not confuse viewer posts with video comments or comments under posts.</p>
	<h3>Will changing my default update existing videos?</h3>
	<p>No. YouTube says the default comment setting applies to new uploads and changing it does not change existing videos. Use an individual video’s settings when you need to change that video.</p>
	<h3>How long do held comments stay available?</h3>
	<p>YouTube says held comments remain in Studio for up to 60 days. Review the Held tab before they expire.</p>
	<h3>Does Basic or Strict reliably identify every inappropriate comment?</h3>
	<p>No. YouTube says its AI may not always get it right. Treat the filter as a way to route comments for review, not a final decision.</p>
	<h3>Can I set blocked words for one video only?</h3>
	<p>No. YouTube applies blocked words, link blocking, and hidden users to every video on your channel and to your channel homepage. To handle one video differently, change that video’s comment setting, for example to Hold all.</p>
	<h3>Why can’t I see a comment a viewer says they posted?</h3>
	<p>Sort the comments by Newest first, then check <strong>Comments &gt; Held</strong>. Held is where YouTube puts comments held by your moderation setting, your blocked words, Link text, and spam reports. If the comment isn’t there, check your hidden users list, the video’s comment and audience settings, and whether the comment was removed.</p>

	<h2 id="about-the-author" tabindex="-1">About the author</h2>
	<p>{BLOG_AUTHOR.bio}</p>
</article>
