// What the feedback page shows and lets each role do, for any state the server can send it.
import { readFileSync } from 'node:fs';

import fc from 'fast-check';
import { parse } from 'svelte/compiler';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';

import { HISTORY_MONTH_PRESETS } from '$lib/historyWindow';
import { isoTimestampArb } from '$lib/server/testarbitraries';
import { visibleText, withoutHtmlComments } from '../../../../blogs/article-text';

import Page from './+page.svelte';

const CATEGORIES = ['question', 'criticism', 'correction', 'request'];
const word = fc.stringMatching(/^[a-z]{4,10}$/);

const settingsArb = fc.record({ enabled: fc.boolean(), cadence: fc.constantFrom('weekly', 'per_100', 'manual'), categories: fc.subarray(CATEGORIES, { minLength: 1 }), threshold: fc.integer({ min: 2, max: 10 }) });
const digestArb = (...statuses: string[]) =>
	fc.record({
		id: fc.integer({ min: 100, max: 999 }), status: fc.constantFrom(...statuses), windowStart: isoTimestampArb, windowEnd: isoTimestampArb, createdAt: isoTimestampArb, clusteringDegraded: fc.constantFrom(0, 1, null),
		commentsClassified: fc.integer({ min: 1000, max: 1999 }), commentsFailed: fc.constantFrom(0, 2345), pooledCount: fc.constantFrom(0, 3456), creditsUsed: fc.constantFrom(null, 4567), error: fc.constantFrom('credits', 'deadline', null)
	});
const attemptArb = (...statuses: string[]) => fc.option(digestArb(...statuses), { nil: null, freq: 2 });
const findingsArb = fc.array(
	fc.record({ category: fc.constantFrom(...CATEGORIES), summary: word.map((text) => `theme ${text}`), evidence: fc.array(fc.record({ sanitizedExcerpt: word.map((text) => `quote ${text}`), hasAbuse: fc.constantFrom(0, 1) }), { maxLength: 3 }) }),
	{ maxLength: 5 }
	// Two findings may read the same; only their ids tell them apart.
).map((findings) => findings.map((finding, i) => ({ ...finding, id: i + 1, supporterCount: 3, evidence: finding.evidence.map((quote, j) => ({ ...quote, id: 10 * (i + 1) + j })) })));

const DATA = {
	ch: { id: 'UC1', title: 'Mine', active: true }, history: { active: false, boundary: null }, dryRunUsed: false, dryRunDeployment: false, ingestionPaused: false,
	digests: [] as object[], currentAttempt: null as object | null, previewAttempt: null as object | null, latest: null as object | null, selected: null as object | null, findings: [] as object[], historyCursor: null as number | null, historyNext: null as number | null,
	settings: { enabled: true, cadence: 'weekly', categories: CATEGORIES, threshold: 3 }, orgRole: 'owner'
};
const draw = (data: Record<string, unknown> = {}, form: unknown = null) => withoutHtmlComments(render(Page, { props: { data: { ...DATA, ...data }, form } as never }).body);

const all = (pattern: RegExp, html: string) => [...html.matchAll(pattern)].map((match) => match[1]);
const forms = (html: string) =>
	[...html.matchAll(/<form\b[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/form>/g)].map(([, action, inner]) => ({
		action, inner,
		disabled: /<button\b[^>]*\sdisabled/.test(inner),
		name: /<button[^>]*aria-label="([^"]*)"/.exec(inner)?.[1],
		fields: Object.fromEntries([...inner.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((match) => [match[1], match[2]]))
	}));
const alerts = (html: string) => all(/<div class="error-box[^"]*" role="alert">([\s\S]*?)<\/div>/g, html).map(visibleText);
const flashes = (html: string) => all(/<div class="flash[^"]*" role="status">([\s\S]*?)<\/div>/g, html).map(visibleText);
const section = (html: string, label: string) => new RegExp(`<section\\b[^>]*aria-label="${label}"[^>]*>([\\s\\S]*?)</section>`).exec(html)?.[1];

test('only an owner gets the controls, each one usable exactly when the server would take it', () => {
	fc.assert(
		fc.property(settingsArb, fc.record({ active: fc.boolean(), draining: fc.boolean(), used: fc.boolean(), dryRunDeployment: fc.boolean() }), fc.constantFrom('attempted', 'dryRunUsed', null), fc.constantFrom('member', 'admin'), (settings, { active, draining, used, dryRunDeployment }, justUsed, role) => {
			const data = { settings, dryRunDeployment, dryRunUsed: used, ch: { ...DATA.ch, active }, history: { active: draining, boundary: null } };
			const reply = justUsed && { scope: 'feedbackDryRun', [justUsed]: true };
			const shown = Object.fromEntries(forms(draw(data, reply)).map((form) => [form.action, form]));
			expect(Object.keys(shown).toSorted()).toEqual(['?/analyzeHistory', '?/dryRun', ...(settings.enabled ? ['?/generate'] : []), '?/settings']);
			expect(shown['?/analyzeHistory'].disabled).toBe(draining || !active || !settings.enabled || dryRunDeployment);
			expect(shown['?/dryRun'].disabled).toBe(used || justUsed !== null || !active);
			const months = HISTORY_MONTH_PRESETS.map(String);
			expect(all(/<option value="(\w+)"/g, shown['?/analyzeHistory'].inner)).toEqual(months);
			expect(all(/<option value="(\w+)"/g, shown['?/dryRun'].inner)).toEqual([...months, 'all']);

			const saved = shown['?/settings'].inner;
			expect(/<input[^>]*name="enabled"[^>]*checked/.test(saved)).toBe(settings.enabled);
			expect(all(/<option value="(\w+)"[^>]*selected/g, saved)).toEqual([settings.cadence]);
			expect(all(/<input[^>]*name="category" value="(\w+)"[^>]*checked/g, saved)).toEqual(settings.categories);
			expect(all(/<input[^>]*name="threshold"[^>]*value="(\d+)"/g, saved)).toEqual([String(settings.threshold)]);

			// Everyone else can still read what is configured.
			const readOnly = draw({ ...data, orgRole: role }, reply);
			expect(forms(readOnly)).toEqual([]);
			const listed = visibleText(section(readOnly, 'Feedback digest settings')!);
			for (const category of CATEGORIES) expect(listed.includes(category)).toBe(settings.categories.includes(category));
			expect(listed).toMatch(new RegExp(`\\b${settings.threshold}\\b`));
		})
	);
});

test('the shown digest lists every finding once under its category with its quotes, or says there are none', () => {
	fc.assert(
		fc.property(digestArb('complete', 'dry-run'), findingsArb, fc.boolean(), fc.constantFrom('selected', 'latest'), (digest, findings, enabled, source) => {
			const body = draw({ [source]: digest, findings, settings: { ...DATA.settings, enabled } });
			const drawn = all(/<p class="finding-summary[^"]*">([^<]*)<\/p>/g, body);
			// A free preview is readable before the digest is ever turned on.
			if (!enabled && digest.status !== 'dry-run') {
				expect(drawn).toEqual([]);
				expect(body).not.toContain(String(digest.commentsClassified));
			} else {
				const ordered = CATEGORIES.flatMap((category) => findings.filter((finding) => finding.category === category));
				expect(drawn).toEqual(ordered.map(({ summary }) => summary));
				expect(all(/(<section class="digest-section)/g, body)).toHaveLength(new Set(findings.map(({ category }) => category)).size);
				expect(all(/<blockquote[^>]*>([^<]*)<\/blockquote>/g, body)).toEqual(ordered.flatMap(({ evidence }) => evidence.map(({ sanitizedExcerpt }) => sanitizedExcerpt)));
				expect(body.includes('class="empty"')).toBe(findings.length === 0);

				const text = visibleText(body);
				expect(text).toContain(String(digest.commentsClassified));
				expect(text.includes('2345')).toBe(digest.commentsFailed > 0);
				expect(text.includes('3456')).toBe(digest.pooledCount > 0);
				// A preview costs nothing, whatever is recorded on it.
				expect(text.includes('4567')).toBe(digest.status === 'complete' && digest.creditsUsed !== null);
				expect(/<p class="muted[^"]*" role="status">/.test(body)).toBe(digest.clusteringDegraded === 1);
				expect(alerts(body)).toEqual([]);
			}
		})
	);
});

test('no two findings of a digest share a list key, which would crash the page in the browser', () => {
	const loops: { expression: { start: number; end: number }; context: { name?: string }; key?: { start: number; end: number } }[] = [];
	const source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
	JSON.stringify(parse(source, { modern: true }).fragment, (_, node) => {
		if (node?.type === 'EachBlock') loops.push(node);
		return node;
	});
	const loop = loops.find(({ expression }) => source.slice(expression.start, expression.end) === 'group.findings')!;
	const keyOf = new Function(loop.context.name!, `return ${source.slice(loop.key!.start, loop.key!.end)}`);
	fc.assert(
		fc.property(findingsArb, (findings) => {
			// Two groups of comments can end up with the same words.
			const rows = findings.map((finding) => ({ ...finding, category: 'question', summary: 'same words' }));
			expect(new Set(rows.map((row) => keyOf(row))).size).toBe(rows.length);
		})
	);
});

test('a chosen digest wins over the latest one and offers the way back', () => {
	fc.assert(
		fc.property(digestArb('complete', 'dry-run'), digestArb('complete'), fc.boolean(), (selected, latest, same) => {
			const chosen = same ? { ...selected, id: latest.id } : { ...selected, id: latest.id + 1, commentsClassified: latest.commentsClassified + 1000 };
			const body = draw({ selected: chosen, latest });
			expect(visibleText(body)).toContain(`${chosen.commentsClassified} classified`);
			expect(all(/href="(\?)"/g, body)).toHaveLength(same ? 0 : 1);
		})
	);
});

test('an original comment appears only on the quote it was asked for, and abusive wording is confirmed first', () => {
	const replyArb = fc.constantFrom({ text: 'ORIGINAL WORDS' }, { error: 'REFUSED' }, { confirmationRequired: true }, null);
	fc.assert(
		fc.property(digestArb('complete'), findingsArb, fc.nat(), replyArb, (latest, findings, pick, reply) => {
			const quotes = findings.flatMap(({ summary, evidence }) => evidence.map((quote, index) => ({ ...quote, summary, index })));
			const target = quotes.length ? quotes[pick % quotes.length] : undefined;
			const body = draw({ latest, findings }, reply && { scope: 'reveal', evidenceId: target?.id ?? 7, ...reply });
			const items = body.split(/<li class="evidence\b/).slice(1).map((item) => item.split('</li>')[0]);
			const listed = CATEGORIES.flatMap((category) => findings.filter((finding) => finding.category === category && finding.evidence.length));
			const shown = listed.flatMap(({ evidence }) => evidence.map(({ id }) => quotes.find((quote) => quote.id === id)!));
			expect(items).toHaveLength(shown.length);
			shown.forEach((quote, index) => {
				const mine = reply !== null && quote === target;
				const revealed = mine && 'text' in reply!;
				const asking = mine && 'confirmationRequired' in reply! && quote.hasAbuse === 1;
				expect(all(/<blockquote[^>]*>([^<]*)</g, items[index])).toEqual([revealed ? 'ORIGINAL WORDS' : quote.sanitizedExcerpt]);
				expect(alerts(items[index]).join().includes('REFUSED')).toBe(mine && 'error' in reply!);
				expect(/^[^>]*concealed/.test(items[index])).toBe(quote.hasAbuse === 1 && !revealed);
				// A shown original can be hidden again; nothing is confirmed on the viewer's behalf.
				expect(forms(items[index]).map(({ action, fields }) => ({ action, fields }))).toEqual(revealed ? [] : [{ action: '?/reveal', fields: { evidenceId: String(quote.id), ...(asking && { confirmedAbuse: 'yes' }) } }]);
				const label = /<button[^>]*aria-label="([^"]*)"/.exec(items[index])![1];
				expect(label).toContain(quote.summary);
				expect(label).toContain(String(quote.index + 1));
			});
			// The answer stays beside its quote, inside the one finding left open.
			expect(alerts(body)).toHaveLength(reply && 'error' in reply && target ? 1 : 0);
			expect(all(/(<details\b[^>]*>)/g, body).map((tag) => /\sopen\b/.test(tag))).toEqual(listed.map(({ evidence }) => reply !== null && evidence.some(({ id }) => id === target?.id)));
		})
	);
});

test('each problem gets its own notice, so none hides another, and only what is running is shown as running', () => {
	fc.assert(
		fc.property(settingsArb, attemptArb('failed', 'deferred'), attemptArb('dry-run-pending', 'dry-run-failed'), attemptArb('dry-run'), fc.record({ ingestionPaused: fc.boolean(), draining: fc.boolean() }), fc.constantFrom('error', 'message', null), (settings, currentAttempt, previewAttempt, selected, { ingestionPaused, draining }, replied) => {
			const body = draw({ settings, currentAttempt, previewAttempt, selected, ingestionPaused, history: { active: draining, boundary: null } }, replied && { [replied]: 'SERVER REPLY' });
			const attempted = settings.enabled && currentAttempt !== null;
			const paused = settings.enabled && ingestionPaused;
			const count = (on: boolean) => (on ? 1 : 0);
			expect(alerts(body)).toHaveLength(count(paused) + count(replied === 'error') + count(previewAttempt?.status === 'dry-run-failed') + count(attempted));
			expect(flashes(body)).toHaveLength(count(replied === 'message') + count(draining) + count(previewAttempt?.status === 'dry-run-pending'));
			expect([...alerts(body), ...flashes(body)].filter((text) => text.includes('SERVER REPLY'))).toHaveLength(count(replied !== null));
			// Running out of credits points at the page that sells them.
			expect(all(/href="(\/usage)"/g, body)).toHaveLength(count(paused) + count(attempted && currentAttempt?.status === 'deferred' && currentAttempt.error === 'credits'));
			// "No digest yet" would contradict the notice above it.
			expect(body.includes('class="empty"')).toBe(selected !== null || (settings.enabled && currentAttempt === null));
			if (attempted) {
				const notice = alerts(body).at(-1)!;
				expect(notice.includes('automatically')).toBe(draining || settings.cadence !== 'manual');
				expect(notice.includes('Generate now')).toBe(!draining && settings.cadence === 'manual');
			}
		})
	);
});

test('a refused history scan links to where the owner can fix it', () => {
	fc.assert(
		fc.property(fc.constantFrom({ historyAccess: 'purchase', href: '/usage' }, { historyAccess: 'key', href: '/org' }, { historyAccess: undefined, href: null }), ({ historyAccess, href }) => {
			const body = draw({}, { error: 'refused', ...(historyAccess && { historyAccess }) });
			expect(all(/href="(\/usage|\/org)"/g, body)).toEqual(href ? [href] : []);
		})
	);
});

test('the history lists every run, links only the ones with a result, and keeps the chosen digest while paging', () => {
	const cursorArb = fc.option(fc.integer({ min: 1, max: 99 }), { nil: null, freq: 2 });
	const digestsArb = fc.uniqueArray(digestArb('complete', 'complete', 'dry-run', 'dry-run-pending', 'dry-run-failed', 'failed', 'deferred'), { selector: ({ id }) => id, maxLength: 3 });
	fc.assert(
		fc.property(digestsArb, fc.option(fc.nat(4)), cursorArb, cursorArb, (digests, pick, historyCursor, historyNext) => {
			const finished = digests.filter(({ status }) => status === 'complete' || status === 'dry-run');
			const latest = finished.find(({ status }) => status === 'complete') ?? null;
			const selected = (pick !== null && finished[pick]) || latest || finished[0] || null;
			const history = section(draw({ digests, latest, selected, historyCursor, historyNext }), 'Digest history');
			// One paid digest alone is already on screen; anything else needs the list to be found.
			const listed = digests.length > 1 || digests.some(({ status }) => status.startsWith('dry-run')) || historyCursor !== null || historyNext !== null;
			expect(history !== undefined).toBe(listed);
			if (history) {
				const rows = history.split(/<li\b/).slice(1).map((row) => row.split('</li>')[0]);
				expect(rows).toHaveLength(digests.length);
				const place = historyCursor === null ? '' : `&amp;history=${historyCursor}`;
				digests.forEach((digest, index) => {
					expect(all(/href="([^"]*)"/g, rows[index])).toEqual(finished.includes(digest) ? [`?digest=${digest.id}${place}`] : []);
					expect(rows[index].includes('aria-current="true"')).toBe(digest.id === selected?.id);
					expect(rows[index].includes('4567')).toBe(digest.status === 'complete' && digest.creditsUsed !== null);
				});
				const keep = selected && selected.id !== latest?.id ? `digest=${selected.id}` : '';
				const paging = all(/<p class="muted[^"]*"><a href="([^"]*)"/g, history);
				expect(paging).toEqual([...(historyCursor === null ? [] : [`?${keep}`]), ...(historyNext === null ? [] : [`?${keep ? `${keep}&amp;` : ''}history=${historyNext}`])]);
			}
		})
	);
});

test('while the data is missing the page shows a loading state and offers nothing to press', () => {
	fc.assert(
		fc.property(fc.constantFrom({ maintenance: true }, { digests: undefined }, { ch: { id: 'UC1', title: '' }, maintenance: true, digests: undefined, settings: undefined }), (missing) => {
			const body = draw(missing);
			expect(body).toContain('aria-busy="true"');
			expect(forms(body)).toEqual([]);
			expect(draw()).not.toContain('aria-busy');
		})
	);
});
