<script lang="ts">
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import ArticleByline from '$lib/components/blogs/ArticleByline.svelte';
	import ArticleContents from '$lib/components/blogs/ArticleContents.svelte';
	import TableScroll from '$lib/components/blogs/TableScroll.svelte';
	import { BLOG_AUTHOR } from '$lib/blogs/author';
	import { OPENAI_KEY_GUIDE, OPENAI_KEY_GUIDE_EDITION, OPENAI_KEY_GUIDE_SECTIONS } from '$lib/blogs/openai-key-guide';
	import type { PageData } from './$types';
	let { data }: { data: PageData } = $props();
</script>

<BlogMeta {...OPENAI_KEY_GUIDE} origin={data.siteOrigin} article />

<nav class="breadcrumbs" aria-label="Breadcrumb">
	<ol><li><a href="/">Home</a></li><li><a href="/guides/">Guides</a></li><li aria-current="page">OpenAI API key for Moderaty</li></ol>
</nav>
<article class="blog-article">
	<h1>{OPENAI_KEY_GUIDE.title}</h1>
	<ArticleByline authorHref="#about-the-author" {...OPENAI_KEY_GUIDE_EDITION} />

	<p>On the Lifetime plan, Moderaty's AI scoring runs on your own OpenAI API key. Moderaty doesn't meter your comments, and OpenAI bills you directly for what your key uses. How much you pay depends on how many comments reach the AI and which optional features you turn on.</p>
	<p>It takes about three steps: set up billing at OpenAI, create a key, and paste it into Moderaty.</p>
	<ArticleContents headings={OPENAI_KEY_GUIDE_SECTIONS} />

	<h2 id="before-you-start" tabindex="-1">Before you start</h2>
	<p>You need three things:</p>
	<ul>
		<li>A Moderaty team on the Lifetime plan.</li>
		<li>The owner role on that team. Only owners see the key form.</li>
		<li>An account on the OpenAI API platform.</li>
	</ul>

	<h2 id="openai-billing" tabindex="-1">Step 1: Set up billing on the OpenAI API platform</h2>
	<p>ChatGPT and the OpenAI API bill separately. A ChatGPT subscription doesn't pay for API usage, so you need billing on the API side even if you already pay for ChatGPT.</p>
	<p>Sign in to the OpenAI API platform, open your billing settings, and add a payment method. OpenAI needs one before it allows paid API usage.</p>

	<h2 id="create-key" tabindex="-1">Step 2: Create an OpenAI API key</h2>
	<ol>
		<li>Go to the API keys page at <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">platform.openai.com/api-keys</a>.</li>
		<li>Create a new secret key.</li>
		<li>Copy the key straight away. OpenAI shows the full key only once. If you lose it, delete it and create a new one.</li>
	</ol>
	<p>Treat the key like a password and don't share it. If you want a monthly spending limit, OpenAI explains how to cap spending for a project key in its <a href="https://help.openai.com/en/articles/9186755" target="_blank" rel="noopener">help article on managing projects</a>.</p>

	<h2 id="add-key" tabindex="-1">Step 3: Add the key in Moderaty</h2>
	<ol>
		<li>Sign in to Moderaty and click <strong>Team</strong> in the top menu.</li>
		<li>Find the <strong>OpenAI key</strong> card.</li>
		<li>Paste your key into <strong>OpenAI API key (starts with sk-)</strong>.</li>
		<li>Click <strong>Save OpenAI key</strong>.</li>
	</ol>
	<p>Before saving, Moderaty sends the key to OpenAI to check that it works. It stores the key encrypted and never shows it again. Once it's saved, the card tells you a team OpenAI key is saved and AI scoring runs on it. The <strong>Usage</strong> page also confirms that scoring runs on your own key.</p>
	<p>If the save fails, the message tells you why:</p>
	<ul>
		<li><strong>"Enter a valid OpenAI API key (it starts with sk-)."</strong> What you pasted isn't a key. Copy it again from OpenAI.</li>
		<li><strong>"OpenAI rejected that key"</strong> Check that you copied the whole key, or create a new one.</li>
		<li><strong>"Could not reach OpenAI to validate the key"</strong> or <strong>"OpenAI could not validate the key right now"</strong> Wait a moment and try again.</li>
	</ul>
	<p>If you limit the key's permissions at OpenAI, it still has to list models, run moderation and make chat completion requests. Moderaty uses all three, so a key without them fails the save check or fails during scoring.</p>

	<h2 id="change-key" tabindex="-1">Change or remove the key</h2>
	<p>On <strong>Team</strong>, click <strong>Remove the saved OpenAI key</strong>. The empty form comes back, and you can save a new key.</p>
	<p>Without a saved key, Moderaty can't run AI scoring on Lifetime. Your rules and protected handles keep working. Moderaty holds every other comment on YouTube and puts it in your review queue, unscored, until you add a key. History scans also need a working key.</p>

	<h2 id="costs" tabindex="-1">What it costs</h2>
	<p>Moderaty doesn't charge per comment on Lifetime. OpenAI charges your key for the AI calls Moderaty makes. These are the models Moderaty uses by default and OpenAI's standard prices, checked on December 12, 2026:</p>
	<TableScroll captionId="openai-costs-caption">
		<table>
			<caption id="openai-costs-caption">OpenAI models Moderaty uses by default and their prices</caption>
			<thead><tr><th scope="col">What Moderaty does</th><th scope="col">OpenAI model</th><th scope="col">When it runs</th><th scope="col">OpenAI price</th></tr></thead>
			<tbody>
				<tr><th scope="row">Moderation score (13 categories)</th><td>omni-moderation-latest</td><td>Each comment the prompt-injection check doesn't flag</td><td>Free</td></tr>
				<tr><th scope="row">Prompt-injection check</th><td>gpt-6-luna</td><td>Each comment that reaches the AI, before the moderation score</td><td>$0.10 per 1M input tokens, $0.01 per 1M cached input tokens, $0.50 per 1M output tokens</td></tr>
				<tr><th scope="row">Tone pass</th><td>gpt-6-luna</td><td>Only on channels set to Edge Lord + Ackchyually, or with a harassment protection turned on, and only when the moderation score is below 0.76</td><td>Same as above</td></tr>
				<tr><th scope="row">Feedback digest</th><td>gpt-6-luna</td><td>Only when you turn the digest on</td><td>Same as above</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>What moves your bill:</p>
	<ul>
		<li><strong>Comment volume.</strong> Each comment that reaches the AI gets one prompt-injection check.</li>
		<li><strong>Settings.</strong> The tone pass adds a second gpt-6-luna call for each comment it checks, and the feedback digest adds its own calls.</li>
		<li><strong>History scans.</strong> A scan scores older comments, so it adds calls for each comment it covers.</li>
		<li><strong>Rules.</strong> A comment that a rule or a protected handle decides never reaches OpenAI, so it costs nothing.</li>
	</ul>
	<p>OpenAI bills by tokens, and a token count depends on the length of each comment. To see what you're actually spending, check the usage in your OpenAI account.</p>

	<h2 id="faq" tabindex="-1">FAQ</h2>
		<h3>Do I need an OpenAI key on the Lifetime plan?</h3>
		<p>Yes. Lifetime runs AI scoring on your own key. Without one, rules and protected handles still run, and every other comment waits in your review queue.</p>
		<h3>Does my ChatGPT Plus subscription cover this?</h3>
		<p>No. OpenAI bills ChatGPT and the API separately.</p>
		<h3>Is OpenAI's moderation model free?</h3>
		<p>Yes. OpenAI says its moderation endpoint is free to use. The prompt-injection check, the tone pass and the feedback digest use gpt-6-luna, which OpenAI charges per token.</p>
		<h3>Who can add the key?</h3>
		<p>The team owner. Other members don't see the key form.</p>
		<h3>Can I see my key in Moderaty after saving it?</h3>
		<p>No. Moderaty stores it encrypted and never displays it. To change it, remove it and save a new one.</p>
		<h3>Does the Hosted plan need a key?</h3>
		<p>No. Hosted runs on Moderaty's own key and uses Moderaty credits. See <a href="/pricing">pricing</a> to compare plans.</p>

	<h2 id="about-the-author" tabindex="-1">About the author</h2>
	<p>{BLOG_AUTHOR.bio}</p>
</article>
