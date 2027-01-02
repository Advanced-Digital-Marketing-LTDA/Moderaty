<script lang="ts">
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import TableScroll from '$lib/components/blogs/TableScroll.svelte';
	import ArticleByline from '$lib/components/blogs/ArticleByline.svelte';
	import ArticleContents from '$lib/components/blogs/ArticleContents.svelte';
	import { BLOG_AUTHOR } from '$lib/blogs/author';
	import {
		COMPARISON_ROWS,
		MODERATY_OPTIONS,
		SCORE_BANDS,
		UNDO_ROWS,
		YOUTUBE_STUDIO_COMPARISON,
		YOUTUBE_STUDIO_COMPARISON_EDITION,
		YOUTUBE_STUDIO_COMPARISON_SECTIONS,
		YOUTUBE_STUDIO_RETRIEVED,
		YOUTUBE_STUDIO_SOURCES
	} from '$lib/blogs/youtube-studio-comparison';
	import { INCLUDED_COMMENTS, MONTHLY_PLAN_USD } from '$lib/landing/cost';
	import type { PageData } from './$types';
	let { data }: { data: PageData } = $props();
	const heading = Object.fromEntries(YOUTUBE_STUDIO_COMPARISON_SECTIONS.map(({ id, title }) => [id, title]));
</script>

<BlogMeta {...YOUTUBE_STUDIO_COMPARISON} origin={data.siteOrigin} article />

<nav class="breadcrumbs" aria-label="Breadcrumb">
	<ol><li><a href="/">Home</a></li><li aria-current="page">YouTube Studio vs Moderaty</li></ol>
</nav>
<article class="blog-article">
	<h1>{YOUTUBE_STUDIO_COMPARISON.title}</h1>
	<ArticleByline authorHref="#about-the-author" {...YOUTUBE_STUDIO_COMPARISON_EDITION} />
	<p>YouTube Studio already holds, hides and removes comments before your viewers see them. Moderaty adds rules, AI scoring, a review queue and an action log for the comments that get published anyway. Read this comparison to decide whether Studio covers your channel on its own.</p>
	<p>I built Moderaty, so weigh this page with that in mind. Every YouTube Studio fact below comes from YouTube Help pages I read on {YOUTUBE_STUDIO_RETRIEVED}, listed in the <a href="#sources">source log</a>.</p>

	<h2 id="summary" tabindex="-1">Summary</h2>
	<p>YouTube Studio's comment controls act before a comment goes public. Basic, Strict and Hold all, plus blocked words and blocked links, keep comments in the Held tab until you approve them. Moderaty starts where those filters stop. It reads published comments, and replies on channels that turn reply moderation on, then applies your rules, protected handles and AI scoring. It sends the comments it is unsure about to your review queue and logs every action.</p>
	<p>If Basic or Strict and a few minutes in the Held tab keep your comment section calm, you may not need Moderaty at all.</p>
	<p><a href="/login">Connect your YouTube channel</a> and run a dry run first. It shows what Moderaty would do and changes nothing on YouTube.</p>
	<ArticleContents headings={YOUTUBE_STUDIO_COMPARISON_SECTIONS} />

	<h2 id="at-a-glance" tabindex="-1">{heading['at-a-glance']}</h2>
	<TableScroll captionId="at-a-glance-caption">
		<table>
			<caption id="at-a-glance-caption">YouTube Studio and Moderaty compared by topic</caption>
			<thead><tr><th scope="col">Topic</th><th scope="col">YouTube Studio</th><th scope="col">Moderaty</th></tr></thead>
			<tbody>
				{#each COMPARISON_ROWS as row (row.topic)}
					<tr><th scope="row">{row.topic}</th><td>{row.studio}</td><td>{row.moderaty}</td></tr>
				{/each}
			</tbody>
		</table>
	</TableScroll>

	<h2 id="native-controls" tabindex="-1">{heading['native-controls']}</h2>
	<p>Every video has a comment setting. Off stops comments, and Pause keeps existing comments while blocking new ones. On comes with a moderation level:</p>
	<ul>
		<li>None holds nothing.</li>
		<li>Basic holds potentially inappropriate comments.</li>
		<li>Strict holds a broader range of potentially inappropriate comments.</li>
		<li>Hold all holds every comment.</li>
	</ul>
	<p>You can also limit commenting to subscribers and channel members, with a minimum subscription time of any duration, 1 hour, 1 day or 1 week. You pick one default for new uploads and can change any video after upload.</p>
	<p>At channel level you get blocked words, blocked links, hidden users and approved users. Blocked words and hidden users apply to every video on the channel, and you can't set them for one video. Studio can hold a comment that matches a blocked word for up to 60 days. Hiding a user removes their comments from all your videos.</p>
	<p>YouTube says Basic and Strict use AI and won't always get it right, so you still check what they hold. The <a href="/guides/youtube-comment-moderation-settings/">YouTube comment settings guide</a> walks through each level.</p>

	<h2 id="comment-rules" tabindex="-1">{heading['comment-rules']}</h2>
	<p>Studio's blocked words, blocked links and hidden users each do one job: hold the comment or hide the user. In Moderaty, you choose the action per rule.</p>
	<ul>
		<li>Keyword rules match words or phrases.</li>
		<li>Regex rules match patterns up to 256 characters. Moderaty refuses unsafe patterns when you save them.</li>
		<li>Blocked-user rules match a YouTube channel ID.</li>
	</ul>
	<p>Each rule can hold a comment for review, reject (hide) it, delete it, or reject it and ban the author. Rules run before AI scoring, so a match decides the comment without an AI credit. You don't have to write any rules. Protected handles run before rules, and Moderaty approves their comments.</p>

	<h2 id="ai-scoring" tabindex="-1">{heading['ai-scoring']}</h2>
	<p>When no rule or protected handle decides a comment, Moderaty screens it for prompt-injection attempts, then sends it to OpenAI moderation. The score is the highest of the 13 category scores.</p>
	<TableScroll captionId="score-bands-caption">
		<table>
			<caption id="score-bands-caption">What Moderaty does at each moderation score</caption>
			<thead><tr><th scope="col">Score</th><th scope="col">What Moderaty does</th></tr></thead>
			<tbody>
				{#each SCORE_BANDS as band (band.score)}
					<tr><th scope="row">{band.score}</th><td>{band.outcome}</td></tr>
				{/each}
			</tbody>
		</table>
	</TableScroll>
	<p>The optional tone pass looks for demeaning, condescending and sarcastic comments, using the video's title and description as context. A tone flag only ever holds a comment for your review. It never deletes and never bans. If scoring fails, the comment goes to your review queue, so Moderaty never approves or removes it on a failed check.</p>
	<p>Treat an AI score as a signal and check it against your own comments. Deletions are permanent, and Moderaty cannot lift a ban. Run a dry run before you let it act.</p>

	<h2 id="review-and-history" tabindex="-1">{heading['review-and-history']}</h2>
	<p>In Studio, you approve, remove, report or hide the user from the Held tab. The Published tab offers the same through its More menu, plus Always approve. Studio keeps held comments for up to 60 days. Its comment search looks at the last 90 days and can't search by user.</p>
	<p>Moderaty's review queue shows each comment, why it was queued and whether YouTube has confirmed the hold. You approve, reject, delete or ban.</p>
	<p>Moderaty's audit log records every action, automatic or manual, with its reason (a rule match or an AI score, for example) and its actor. It writes down the intended action before it contacts YouTube, then records whether YouTube completed it.</p>
	<TableScroll captionId="undo-caption">
		<table>
			<caption id="undo-caption">Which Moderaty actions you can undo</caption>
			<thead><tr><th scope="col">Action</th><th scope="col">Can you undo it in Moderaty?</th></tr></thead>
			<tbody>
				{#each UNDO_ROWS as row (row.action)}
					<tr><th scope="row">{row.action}</th><td>{row.undo}</td></tr>
				{/each}
			</tbody>
		</table>
	</TableScroll>
	<p>The log keeps up to 500 characters of each comment. Moderaty erases commenter handles after 30 days, and you can erase them sooner.</p>
	<p>A dry run replays 1, 3, 6, 12 or 24 months of past comments, or all of them, and changes nothing on YouTube. On the hosted service, an unpaid account gets one free dry run in total, which scores the newest 100 comments. A history scan can then moderate older comments for real.</p>

	<h2 id="feedback-digests" tabindex="-1">{heading['feedback-digests']}</h2>
	<p>Studio gives you AI comment summaries through Get Summary, and comment topics that group comments on videos with large comment sections.</p>
	<p>Moderaty's feedback digest is off until you turn it on. It groups recurring questions, substantive criticism, corrections and requests from top-level comments. You run it weekly, every 100 new comments, or on demand. You set how many comments, from 2 to 10, a theme needs before it becomes a finding. The digest hides abusive wording until you choose to reveal it. It never replies and never changes a moderation decision.</p>

	<h2 id="moderators-and-roles" tabindex="-1">{heading['moderators-and-roles']}</h2>
	<p>Studio uses channel permissions, with roles such as Owner, Manager, Editor and Viewer. Comment moderators are separate, and they act from the video's watch page without access to your channel in Studio.</p>
	<ul>
		<li>Standard moderators can hold comments, report them, and add or remove hidden users.</li>
		<li>Managing moderators can also change video comment settings, manage blocked words, turn link blocking on or off, and add or remove standard moderators and approved users.</li>
	</ul>
	<p>Neither kind of moderator can pin or unpin comments.</p>
	<p>Moderaty uses team roles:</p>
	<ul>
		<li>Members work the review queue, manage rules and protected handles, read the audit log and digests, change sensitivity, pause moderation and run previews.</li>
		<li>Admins can also connect and disconnect channels and invite members or admins.</li>
		<li>Owners can also change roles and manage billing, feedback settings and the lifetime OpenAI key.</li>
	</ul>

	<h2 id="coverage" tabindex="-1">{heading.coverage}</h2>
	<p>Moderaty checks published top-level comments on connected, active channels. Reply moderation is off by default, and the channel owner turns it on per channel. Once it's on, Moderaty checks replies posted after that point, in threads whose top-level comment is up to 3 days old. It never moderates the channel owner's own replies.</p>
	<p>Moderaty does not:</p>
	<ul>
		<li>moderate live chat</li>
		<li>read YouTube's Held queue or comments YouTube marked as likely spam</li>
		<li>stop a comment from going public first</li>
		<li>write replies or post as you</li>
		<li>act in real time. It works through comments in background batches of up to 100.</li>
	</ul>
	<p>History scans, dry runs and feedback digests use top-level comments only.</p>

	<h2 id="who-may-not-need" tabindex="-1">{heading['who-may-not-need']}</h2>
	<ul>
		<li>Channels where Basic or Strict, plus a short blocked-words list, keeps the Held tab small enough to clear by hand. Studio is enough.</li>
		<li>Channels that want every comment approved before it shows. Hold all already does that.</li>
		<li>Live-first channels. Moderaty doesn't touch live chat.</li>
		<li>Channels that want help answering fans. Moderaty never replies.</li>
		<li>Channels whose backlog sits in the Held tab. Moderaty never reads it, so you still clear it in Studio.</li>
	</ul>

	<h2 id="when-you-need-software" tabindex="-1">{heading['when-you-need-software']}</h2>
	<p>Look at a tool like Moderaty when at least one of these fits your channel:</p>
	<ul>
		<li>Hate, spam or scams get past Basic or Strict and stay public until you find them. Sub4Sub Andy keeps coming back under every upload.</li>
		<li>Blocked words are too blunt. You want patterns, a different action per rule, or exceptions for your regulars.</li>
		<li>You want to stop reading the worst comments yourself, with doubtful calls still routed to you.</li>
		<li>More than one person moderates, and you want a record of who did what and why.</li>
		<li>You want to test your settings on months of old comments before anything changes.</li>
	</ul>
	<p>Our <a href="/guides/youtube-comment-moderation/">YouTube comment moderation guide</a> covers Studio's tools in more depth, and the <a href="/guides/comment-review-routine/">comment review routine</a> keeps the Held tab short either way.</p>

	<h2 id="costs" tabindex="-1">{heading.costs}</h2>
	<TableScroll captionId="moderaty-options-caption">
		<table>
			<caption id="moderaty-options-caption">Moderaty hosting options and prices</caption>
			<thead><tr><th scope="col">Option</th><th scope="col">Price</th><th scope="col">You also pay</th><th scope="col">What you get</th></tr></thead>
			<tbody>
				{#each MODERATY_OPTIONS as option (option.name)}
					<tr><th scope="row">{option.name}</th><td>{option.price}</td><td>{option.alsoPay}</td><td>{option.get}</td></tr>
				{/each}
			</tbody>
		</table>
	</TableScroll>
	<p>One credit covers one AI moderation score, and a digest classification uses another. Rule matches and protected handles use no moderation credit. When credits run out, AI scoring pauses and your rules and protected handles keep working.</p>
	<p>Say a month brings 900 moderation scores and 100 digest classifications. That uses the full allowance plus one 500-credit bundle: $29.40 including the subscription, with 400 purchased credits left on your balance.</p>
	<p>Pick self-hosted if your use is noncommercial, you can run a server and you want to manage your own key. Pick hosted monthly if you want Moderaty to run the service and supply the AI key. Pick lifetime if you want hosted access with no monthly bill and can provide an OpenAI key. You can get a full refund within 7 days of any charge. The <a href="/pricing">pricing page</a> has current offers and availability.</p>

	<h2 id="sources" tabindex="-1">{heading.sources}</h2>
	<p>Every YouTube Studio fact on this page was read from the YouTube Help pages below on <time datetime={YOUTUBE_STUDIO_RETRIEVED}>{YOUTUBE_STUDIO_RETRIEVED}</time>.</p>
	<ul>
		{#each Object.values(YOUTUBE_STUDIO_SOURCES) as source (source.href)}
			<li><a href={source.href} target="_blank" rel="noopener noreferrer">{source.label}</a></li>
		{/each}
	</ul>

	<h2 id="faq" tabindex="-1">{heading.faq}</h2>
	<h3>Does Moderaty replace YouTube Studio's comment settings?</h3>
	<p>No. Keep Basic or Strict on. Studio holds comments before they go public, and Moderaty works on what gets published.</p>
	<h3>Can Moderaty moderate held comments or live chat?</h3>
	<p>No. Moderaty does not read YouTube's Held queue, comments YouTube marked as likely spam, or live chat.</p>
	<h3>Can I undo a Moderaty action?</h3>
	<p>You can restore held and rejected comments from the audit log. Deletions are permanent, and Moderaty cannot lift a ban.</p>
	<h3>How much does Moderaty cost?</h3>
	<p>Self-hosting for noncommercial use is $0 from Moderaty, and you pay your own hosting and OpenAI costs. Hosted is ${MONTHLY_PLAN_USD} a month with {INCLUDED_COMMENTS} AI classifications. Lifetime is $49 once, on your own OpenAI key.</p>
	<h3>Does Moderaty reply to comments?</h3>
	<p>No. Moderaty never writes replies or posts as you.</p>

	<h2 id="try-it" tabindex="-1">Try it on your own comments first.</h2>
	<p>A dry run shows what Moderaty would hold, delete or ban on your channel and changes nothing on YouTube. Keep Studio's filters on. Moderaty handles what gets past them.</p>
	<p><a href="/login">Connect your YouTube channel</a> · <a href="/pricing">See pricing</a></p>

	<h2 id="about-the-author" tabindex="-1">About the author</h2>
	<p>{BLOG_AUTHOR.bio}</p>
</article>
