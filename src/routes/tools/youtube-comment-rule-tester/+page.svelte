<script lang="ts">
	import { tick } from 'svelte';
	import EmptyState from '$lib/EmptyState.svelte';
	import ArticleContents from '$lib/components/blogs/ArticleContents.svelte';
	import BlogMeta from '$lib/components/blogs/BlogMeta.svelte';
	import TableScroll from '$lib/components/blogs/TableScroll.svelte';
	import { EXAMPLE_COMMENTS, EXAMPLE_RULES, YOUTUBE_RULE_TESTER, YOUTUBE_RULE_TESTER_SECTIONS } from '$lib/tools/rule-tester-content';
	import RuleTesterWorker from '$lib/tools/ruleTester.worker?worker';
	import { runRuleTest } from '$lib/tools/ruleTesterClient';
	import { MAX_COMMENTS, MAX_COMMENT_LENGTH, MAX_RULES, type CommentOutcome, type RuleTestRun } from '$lib/tools/ruleTesterContract';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const schema = $derived({
		'@context': 'https://schema.org',
		'@type': 'WebApplication',
		name: YOUTUBE_RULE_TESTER.title,
		url: new URL(YOUTUBE_RULE_TESTER.path, data.siteOrigin).href,
		applicationCategory: 'UtilitiesApplication',
		operatingSystem: 'Any',
		description: YOUTUBE_RULE_TESTER.description,
		offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
		inLanguage: 'en'
	});

	const TYPES = [
		{ value: 'keyword', label: 'Keyword' },
		{ value: 'regex', label: 'Regex' },
		{ value: 'user', label: 'Blocked user (channel ID)' }
	];
	const ACTIONS = [
		{ value: 'hold', label: 'Hold for review' },
		{ value: 'reject', label: 'Reject (hide)' },
		{ value: 'delete', label: 'Delete permanently' },
		{ value: 'ban', label: 'Reject + ban author' }
	];
	const OUTCOMES: Record<NonNullable<CommentOutcome['match']>['action'], string> = {
		hold: 'Held for your review',
		reject: 'Rejected and hidden on YouTube',
		delete: 'Deleted permanently',
		ban: 'Rejected, and the author is banned from your channel'
	};

	let nextKey = 0;
	const withKey = <T,>(row: T) => ({ ...row, key: nextKey++ });

	let rules = $state(EXAMPLE_RULES.map(withKey));
	let comments = $state(EXAMPLE_COMMENTS.map(withKey));
	let running = $state(false);
	let run = $state<RuleTestRun | null>(null);
	let resultsEl: HTMLDivElement | undefined;

	const hasUserRule = $derived(rules.some((rule) => rule.type === 'user'));

	// An edit makes the last result stale, so it is cleared instead of describing rules that are no longer on the page.
	const clearResults = () => { run = null; };

	function addRule() {
		rules.push(withKey({ type: 'keyword', pattern: '', action: 'hold' }));
		clearResults();
	}
	function addComment() {
		comments.push(withKey({ text: '', authorChannelId: '' }));
		clearResults();
	}
	function removeRule(key: number) {
		rules = rules.filter((rule) => rule.key !== key);
		clearResults();
	}
	function removeComment(key: number) {
		comments = comments.filter((comment) => comment.key !== key);
		clearResults();
	}

	async function test(event: SubmitEvent) {
		event.preventDefault();
		running = true;
		run = null;
		try {
			run = await runRuleTest(
				{
					rules: rules.map(({ type, pattern, action }) => ({ type, pattern, action })),
					comments: comments.map(({ text, authorChannelId }) => ({ text, authorChannelId }))
				},
				() => new RuleTesterWorker()
			);
		} catch (error) {
			console.error('Rule tester: the check failed', error);
			run = { ok: false, errors: ['The rule check stopped before it finished. Try again, or test fewer regex rules at once.'] };
		} finally {
			running = false;
		}
		// Moving focus lets a screen reader read the results once, in order.
		await tick();
		resultsEl?.focus();
	}
</script>

<BlogMeta {...YOUTUBE_RULE_TESTER} origin={data.siteOrigin} {schema} />

<nav class="breadcrumbs" aria-label="Breadcrumb">
	<ol><li><a href="/">Home</a></li><li aria-current="page">{YOUTUBE_RULE_TESTER.title}</li></ol>
</nav>

<article class="blog-article">
	<h1>YouTube comment rule tester</h1>
	<p>Find out who gets bonked before anybody gets bonked. Write a moderation rule, add a few sample comments, and see which rule matches and what Moderaty would do.</p>
	<p>It's free and you don't need to sign in or connect a channel. The test runs in your browser, so your rules and comments stay on your device.</p>

	<ArticleContents headings={YOUTUBE_RULE_TESTER_SECTIONS} />

	<h2 id="tester" tabindex="-1">Test your rules</h2>
	<p>The rules and comments below are made-up examples. Swap in your own.</p>

	<form onsubmit={test} oninput={clearResults} aria-label="Rule tester">
		<fieldset disabled={running}>
			<legend>Rules</legend>
			{#each rules as rule, index (rule.key)}
				<div class="row" role="group" aria-label="Rule {index + 1}">
					<p class="row-title">Rule {index + 1}</p>
					<div class="fields">
						<div>
							<label for="type-{rule.key}">Type<span class="sr-only"> for rule {index + 1}</span></label>
							<select id="type-{rule.key}" bind:value={rule.type}>
								{#each TYPES as type (type.value)}<option value={type.value}>{type.label}</option>{/each}
							</select>
						</div>
						<div>
							<label for="action-{rule.key}">Action<span class="sr-only"> for rule {index + 1}</span></label>
							<select id="action-{rule.key}" bind:value={rule.action}>
								{#each ACTIONS as action (action.value)}<option value={action.value}>{action.label}</option>{/each}
							</select>
						</div>
						<div class="wide">
							<label for="pattern-{rule.key}">{rule.type === 'user' ? 'Channel ID' : 'Pattern'}<span class="sr-only"> for rule {index + 1}</span></label>
							<input id="pattern-{rule.key}" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" bind:value={rule.pattern} />
						</div>
					</div>
					<button type="button" class="quiet btn-press" aria-label="Remove rule {index + 1}" onclick={() => removeRule(rule.key)}>Remove</button>
				</div>
			{/each}
			<button type="button" class="secondary btn-press" disabled={rules.length >= MAX_RULES} onclick={addRule}>Add a rule</button>
		</fieldset>

		<fieldset disabled={running}>
			<legend>Sample comments</legend>
			{#each comments as comment, index (comment.key)}
				<div class="row" role="group" aria-label="Comment {index + 1}">
					<label for="comment-{comment.key}">Comment {index + 1}</label>
					<textarea id="comment-{comment.key}" rows="2" maxlength={MAX_COMMENT_LENGTH} bind:value={comment.text}></textarea>
					{#if hasUserRule}
						<label for="author-{comment.key}">Author's channel ID for comment {index + 1}</label>
						<input id="author-{comment.key}" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" bind:value={comment.authorChannelId} />
					{/if}
					<button type="button" class="quiet btn-press" aria-label="Remove comment {index + 1}" onclick={() => removeComment(comment.key)}>Remove</button>
				</div>
			{/each}
			<button type="button" class="secondary btn-press" disabled={comments.length >= MAX_COMMENTS} onclick={addComment}>Add a comment</button>
		</fieldset>

		<button type="submit" class="submit btn-press" disabled={running}>{running ? 'Testing rules…' : 'Test rules'}</button>
	</form>

	<div class="results" tabindex="-1" role="region" aria-label="Results" aria-busy={running} bind:this={resultsEl}>
		{#if running}
			<p role="status">Checking your rules…</p>
			<div class="skeleton" aria-hidden="true"></div>
			<div class="skeleton" aria-hidden="true"></div>
		{:else if run === null}
			<EmptyState title="No results yet." hint="Press Test rules to run your comments through your rules." />
		{:else if !run.ok}
			<div class="error-box" role="alert">
				{#each run.errors as message (message)}<p>{message}</p>{/each}
			</div>
		{:else}
			<ol class="outcomes">
				{#each run.results as result, index (index)}
					<li>
						<blockquote>{result.text}</blockquote>
						{#if result.match}
							<p class="verdict"><strong>{OUTCOMES[result.match.action]}</strong></p>
							<p class="why">Matched rule {result.match.ruleNumber}: <code>{result.match.pattern}</code></p>
						{:else}
							<p class="verdict"><strong>No rule matched</strong></p>
							<p class="why">On a connected channel, AI scoring checks this comment next.</p>
						{/if}
					</li>
				{/each}
			</ol>
			<p class="note">These results are illustrative. They cover the comments you typed here and are not a scan of your channel.</p>
		{/if}
	</div>

	<h2 id="read-the-results" tabindex="-1">How to read the results</h2>
	<p>The tester runs the same rule engine Moderaty uses on connected channels. It checks your rules and nothing else, and it takes no action on YouTube.</p>
	<ul>
		<li><strong>Held for your review:</strong> Moderaty holds the comment on YouTube and waits for your decision.</li>
		<li><strong>Rejected:</strong> Moderaty hides the comment from viewers.</li>
		<li><strong>Deleted permanently:</strong> the comment is gone and nobody can restore it.</li>
		<li><strong>Rejected and banned:</strong> Moderaty hides the comment and bans its author from your channel.</li>
		<li><strong>No rule matched:</strong> the comment moves on to AI scoring, which can still hold or reject it.</li>
	</ul>
	<p>On a connected channel, Moderaty checks protected handles before your rules. A comment from a handle you protect skips every rule.</p>

	<h2 id="rule-types" tabindex="-1">Which rule type to use</h2>
	<TableScroll captionId="rule-types-caption">
		<table>
			<caption id="rule-types-caption">Moderaty rule types</caption>
			<thead><tr><th scope="col">Type</th><th scope="col">What it matches</th><th scope="col">Use it for</th></tr></thead>
			<tbody>
				<tr><th scope="row">Keyword</th><td>The text anywhere in the comment, in upper or lower case. It also matches inside longer words.</td><td>Scam phrases and names you never want to see</td></tr>
				<tr><th scope="row">Regex</th><td>A pattern, in upper or lower case</td><td>Spam that changes its spelling or spacing</td></tr>
				<tr><th scope="row">Blocked user</th><td>One exact channel ID</td><td>A person who keeps coming back</td></tr>
			</tbody>
		</table>
	</TableScroll>
	<p>Moderaty refuses a regex that could take too long to run, and the tester refuses the same ones. If you see "unsafe regex", simplify the repeated parts of your pattern.</p>

	<h2 id="which-rule-wins" tabindex="-1">Which rule wins</h2>
	<p>When several rules match one comment, the longest pattern wins. A rule for "free crypto" beats a rule for "crypto". If two matching patterns are the same length, the older rule wins.</p>
	<p>Short keywords are where good comments get hurt. A rule for "hate" also hits "whatever", so test a few innocent comments before you pick a harsh action. The <a href="/guides/youtube-comment-moderation/">YouTube comment moderation guide</a> covers when to hold, reject or ban.</p>

	<h2 id="your-channel" tabindex="-1">Try it on your real comments</h2>
	<p>Moderaty's moderation preview runs your rules and AI scoring on past comments from your own channel and changes nothing on YouTube. An unpaid account gets one free preview, which checks your newest 100 comments. You sign in with Google and connect your channel first. The <a href="/security/">security page</a> explains what that access covers.</p>
	<p class="closing-links"><a class="cta" href="/login">Sign in to run a free preview</a><a href="/pricing">See pricing</a></p>
</article>

<style>
	form { display: grid; gap: 24px; margin-bottom: 24px; }
	fieldset { display: grid; gap: 16px; min-width: 0; margin: 0; padding: 24px; border: 1px solid var(--line-strong); border-radius: var(--radius); }
	legend { padding: 0 8px; font-weight: 600; }
	.row { display: grid; gap: 8px; min-width: 0; padding-bottom: 16px; border-bottom: 1px solid var(--line-strong); }
	.row .row-title { margin: 0; font-size: 16px; font-weight: 600; }
	.fields { display: grid; gap: 12px; }
	.fields > div { display: grid; gap: 4px; min-width: 0; }
	@media (min-width: 600px) {
		.fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
		.fields .wide { grid-column: 1 / -1; }
	}
	label { font-size: 14px; color: var(--text-2); }
	input,
	select,
	textarea { width: 100%; min-height: 44px; font-size: 16px; border: 1px solid var(--text-2); border-radius: var(--radius-sm); }
	button { min-height: 44px; padding: 0 16px; border-radius: var(--radius-sm); font: inherit; font-size: 16px; cursor: pointer; }
	button:disabled { opacity: 0.5; cursor: default; }
	.quiet { justify-self: start; padding: 0; border: 0; background: none; color: var(--text-2); text-decoration: underline; text-underline-offset: 4px; }
	.quiet:hover { color: var(--paper); }
	.secondary { justify-self: start; border: 1px solid var(--text-2); background: var(--surface); color: var(--text); }
	.submit { justify-self: start; min-height: 48px; padding: 0 20px; border: 0; background: var(--accent); color: var(--bg); font-weight: 600; }
	.submit:hover:not(:disabled) { background: var(--accent-press); }
	button:focus-visible,
	input:focus-visible,
	select:focus-visible,
	textarea:focus-visible,
	.results:focus-visible { outline: 2px solid var(--paper); outline-offset: 3px; }
	.results { padding: 24px; border: 1px solid var(--line-strong); border-radius: var(--radius); background: var(--surface); scroll-margin-top: 96px; }
	.outcomes { display: grid; gap: 24px; margin: 0 0 24px; padding: 0; list-style: none; }
	.outcomes blockquote { margin: 0 0 8px; white-space: pre-wrap; background: var(--bg); }
	.outcomes p { margin: 0; }
	.outcomes .why { font-size: 16px; color: var(--text-2); }
	.results .note { margin: 0; font-size: 16px; }
	.error-box p { margin: 0; }
	.skeleton { height: 64px; margin-top: 16px; border-radius: var(--radius-sm); }
	.closing-links { display: flex; flex-wrap: wrap; align-items: center; gap: 16px 24px; }
	a.cta { display: inline-flex; align-items: center; min-height: 48px; padding: 0 20px; background: var(--accent); color: var(--bg); font-weight: 600; text-decoration: none; }
	a.cta:hover { background: var(--accent-press); }
</style>
