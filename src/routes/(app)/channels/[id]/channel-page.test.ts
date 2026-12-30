// The channel shell and overview page, for any channel. The components run against data the test
// holds, so saving the protection boxes can be played through as a browser would.
import * as fc from 'fast-check';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import DryRunDeploymentBanner from '$lib/DryRunDeploymentBanner.svelte';
import SensitivitySwitch from '$lib/SensitivitySwitch.svelte';
import Ticker from '$lib/Ticker.svelte';
import { historyMonthsForPreview, previewReachesBeforeConnect } from '$lib/dryRunPreview';
import { HISTORY_MONTH_PRESETS } from '$lib/historyWindow';
import { INTENT_RELEASE_MS, armIntentRelease } from '$lib/intentRelease';
import { relativeTime } from '$lib/relative-time';
import { replyCheckShortfall, replyCheckStatus } from '$lib/replyCheckStatus';
import { runFailureAction } from '$lib/runHealth';
import { compileComponent } from '../../../../../tests/support/compileComponent';
import { visibleText, withoutHtmlComments } from '../../../blogs/article-text';

import Layout from './+layout.svelte';

const overview = compileComponent(new URL('./+page.svelte', import.meta.url), {
	values: ['protectLgbtqia', 'protectWomen', 'protectionsSaving', 'protectionsQueued', 'protectionsForm', 'dryRunPending'],
	derived: ['lgbtqiaChecked', 'womenChecked'],
	functions: ['protectionChanged'],
	modules: {
		'$lib/runHealth': { runFailureAction },
		'$app/forms': { enhance: () => {} },
		'$lib/auto-refresh.svelte': { autoRefresh: () => {} },
		'$lib/intentRelease': { armIntentRelease },
		'$lib/SensitivitySwitch.svelte': { default: SensitivitySwitch },
		'$lib/replyCheckStatus': { replyCheckShortfall, replyCheckStatus },
		'$lib/relative-time': { relativeTime },
		'$lib/dryRunPreview': { historyMonthsForPreview, previewReachesBeforeConnect },
		'$lib/historyWindow': { HISTORY_MONTH_PRESETS }
	}
});

const shell = compileComponent(new URL('./+layout.svelte', import.meta.url), {
	functions: ['onTabKeydown'],
	modules: {
		'$lib/DryRunDeploymentBanner.svelte': { default: DryRunDeploymentBanner },
		'$lib/Ticker.svelte': { default: Ticker },
		'$lib/relative-time': { relativeTime },
		'$lib/runHealth': { runFailureAction }
	}
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-07T12:00:00.000Z'));
});

afterEach(() => {
	vi.useRealTimers();
});

const word = fc.stringMatching(/^[a-z]{3,8}$/);
const phrase = fc.array(word, { minLength: 1, maxLength: 4 }).map((words) => words.join(' '));
const flag = fc.constantFrom(0, 1);
const past = fc.integer({ min: 1, max: 1000 }).map((hours) => new Date(Date.parse('2026-11-07T12:00:00.000Z') - hours * 3_600_000).toISOString());
const role = fc.constantFrom('owner', 'admin', 'member');
const channel = fc.record({
	id: fc.stringMatching(/^UC[A-Za-z0-9]{10}$/),
	title: phrase.map((text) => `The ${text} show`),
	lastRunAt: fc.option(past),
	lastRunStatus: fc.constantFrom('success', 'failed', null),
	lastRunError: fc.constantFrom('quota', 'auth', null),
	lastSuccessAt: fc.option(past),
	toneLevel: fc.constantFrom(1, 2),
	protectLgbtqia: flag,
	protectWomen: flag,
	active: flag,
	scanning: fc.boolean(),
	moderationDryRunUsed: fc.boolean(),
	dryRunScanning: fc.boolean(),
	connectedAt: past,
	moderateRepliesSince: fc.option(past),
	replySweepBoundary: fc.option(past),
	replySweepLastAt: fc.option(past),
	replySweepShortfall: fc.option(fc.nat(9))
});
type Channel = typeof channel extends fc.Arbitrary<infer T> ? T : never;

const pageData = (ch: Channel, orgRole: string) => ({ ch: { ...ch }, pending: 0, banned: 0, tab: 'overview', maintenance: false, orgRole, replyPause: null, dryRunDeployment: false });
const draw = (ch: Channel, orgRole = 'owner', form: unknown = null) =>
	withoutHtmlComments(render(overview.Component, { props: { data: pageData(ch, orgRole), form } as never }).body);

const all = (pattern: RegExp, html: string) => [...html.matchAll(pattern)].map((match) => match[1]);
const forms = (html: string) =>
	[...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)].map(([, attributes, inner]) => ({
		action: /action="\?\/(\w+)"/.exec(attributes)![1],
		inner,
		fields: Object.fromEntries([...inner.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((match) => [match[1], match[2]]))
	}));
const announced = (html: string, kind: 'alert' | 'status') => all(new RegExp(`<p[^>]*role="${kind}"[^>]*>([\\s\\S]*?)</p>`, 'g'), html).map((text) => visibleText(text).replace(/\s+/g, ' ').trim());
const checked = (tag: string) => /\schecked(?=[\s=/>])/.test(tag);
const box = (html: string, name: string) => new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html)![0];

function resetState() {
	Object.assign(overview.state, { protectLgbtqia: null, protectWomen: null, protectionsSaving: false, protectionsQueued: false, protectionsForm: undefined, dryRunPending: false });
}

beforeEach(resetState);

// ── the shell ──────────────────────────────────────────────────────────

const shellData = fc.record({
	ch: channel,
	pending: fc.nat(500),
	banned: fc.nat(500),
	tab: fc.constantFrom('overview', 'rules', 'queue', 'feedback', 'log'),
	maintenance: fc.boolean(),
	orgRole: role,
	dryRunDeployment: fc.boolean()
});
const children = createRawSnippet(() => ({ render: () => '<p>CHILD_PAGE_CONTENT</p>' }));
const drawShell = (data: unknown) => withoutHtmlComments(render(Layout, { props: { data, children } as never }).body);

test('the header shows the channel’s one true state, and links to the queue exactly when something waits', () => {
	fc.assert(
		fc.property(shellData, (generated) => {
			const data = { ...generated, maintenance: false };
			const { ch, pending, banned } = data;
			const body = drawShell(data);
			const status = /<div class="protected[^"]*">([\s\S]*?)<div class="banned/.exec(body)![1];
			const state = ch.active === 0 ? 'paused' : ch.lastRunStatus === 'failed' ? 'failed' : ch.lastRunStatus === 'success' ? 'protected' : 'unchecked';
			expect(all(/\b(paused|failed|protected|unchecked)-label\b/g, status)).toEqual([state]);
			const waiting = [...status.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(([, href, text]) => [href, Number.parseInt(text, 10)]);
			expect(waiting).toEqual(pending > 0 ? [[`/channels/${ch.id}/queue`, pending]] : []);
			if (state === 'failed') expect(visibleText(status)).toContain(runFailureAction(ch.lastRunError));
			const sub = visibleText(/<p class="mono channel-sub[^"]*">([\s\S]*?)<\/p>/.exec(body)![1]);
			expect(sub).toContain(ch.id);
			if (ch.lastRunAt) expect(sub).toContain(relativeTime(ch.lastRunAt));
			else expect(sub).not.toContain('ago');
			expect(visibleText(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(body)![1]).trim()).toBe(ch.title);
			expect(visibleText(/<span class="banned-count[^"]*">([\s\S]*?)<\/span><\/span>/.exec(body)![1]).trim()).toBe(String(banned));
			expect(body).toContain('href="/dashboard"');
		})
	);
});

test('the shell marks one tab of five, shows its child, and in an outage shows neither', () => {
	fc.assert(
		fc.property(shellData, (data) => {
			const body = drawShell(data);
			const tabs = [...body.matchAll(/<a[^>]*role="tab"[^>]*>([\s\S]*?)<\/a>/g)].map(([tag, label]) => ({
				href: /href="([^"]*)"/.exec(tag)![1],
				selected: tag.includes('aria-selected="true"'),
				label: visibleText(label)
			}));
			if (data.maintenance) {
				expect(body).toContain('role="alert"');
				expect(tabs).toEqual([]);
				expect(body).not.toContain('CHILD_PAGE_CONTENT');
				return;
			}
			const base = `/channels/${data.ch.id}`;
			const hrefs = { overview: base, rules: `${base}/rules`, queue: `${base}/queue`, feedback: `${base}/feedback`, log: `${base}/log` };
			expect(tabs.map((tab) => tab.href)).toEqual(Object.values(hrefs));
			expect(tabs.filter((tab) => tab.selected).map((tab) => tab.href)).toEqual([hrefs[data.tab]]);
			expect(tabs[2].label).toContain(String(data.pending));
			expect(body).toContain('CHILD_PAGE_CONTENT');
			expect(body.includes('data-testid="dry-run-deployment-banner"')).toBe(data.dryRunDeployment);
		})
	);
});

test('the arrow keys move between tabs and wrap round, and other keys are left alone', () => {
	// Rendering is lazy: reading the body runs the script.
	void render(shell.Component, { props: { data: { ch: {}, maintenance: true }, children } as never }).body;
	fc.assert(
		fc.property(
			fc.integer({ min: 2, max: 8 }),
			fc.nat(),
			fc.oneof(fc.constantFrom('ArrowRight', 'ArrowLeft'), fc.constantFrom('ArrowUp', 'Enter', 'Tab', 'a')),
			(count, position, key) => {
				const focused: number[] = [];
				const links: { focus: () => number; closest: () => unknown }[] = Array.from({ length: count }, (_, index) => ({
					focus: () => focused.push(index),
					closest: () => ({ querySelectorAll: () => links })
				}));
				const from = position % count;
				let prevented = false;
				shell.handles.onTabKeydown({ key, currentTarget: links[from], preventDefault: () => (prevented = true) });
				const step = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0;
				expect(focused).toEqual(step ? [(from + step + count) % count] : []);
				expect(prevented).toBe(step !== 0);
			}
		)
	);
});

// ── the overview's controls ────────────────────────────────────────────

test('each state and role gets exactly its controls, each posting this channel and named for it', () => {
	fc.assert(
		fc.property(channel, role, (ch, orgRole) => {
			resetState();
			const body = draw(ch, orgRole);
			const active = ch.active === 1;
			const manages = orgRole !== 'member';
			const posted = forms(body);
			expect(posted.map((form) => form.action).toSorted()).toEqual([
				'setPaused', 'setProtections', 'setToneLevel',
				...(active ? ['analyzeHistory'] : []),
				...(active && !ch.moderationDryRunUsed ? ['dryRun'] : []),
				...(orgRole === 'owner' ? ['setModerateReplies'] : []),
				...(manages ? ['disconnectChannel'] : [])
			].toSorted());
			for (const form of posted) if (form.action !== 'setModerateReplies') expect(form.fields.channelId).toBe(ch.id);
			const fields = Object.fromEntries(posted.map((form) => [form.action, form.fields]));
			expect(fields.setPaused.paused).toBe(String(active));
			expect(fields.setToneLevel.toneLevel).toBe(String(ch.toneLevel));
			expect(checked(box(body, 'protectLgbtqia'))).toBe(ch.protectLgbtqia === 1);
			expect(checked(box(body, 'protectWomen'))).toBe(ch.protectWomen === 1);
			expect(body.includes('class="paused-banner')).toBe(!active);
			// The switch starts again for another channel.
			expect(overview.keys).toContain(ch.id);

			// Every choice has a label, and every button that acts says on which channel.
			for (const [tag] of body.matchAll(/<select[^>]*>/g)) expect(tag).toContain(ch.title);
			for (const [tag] of body.matchAll(/<input[^>]*type="checkbox"[^>]*>/g)) expect(body).toContain(`for="${/id="([^"]*)"/.exec(tag)![1]}"`);
			const names = [...body.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)]
				.filter(([, attributes]) => !attributes.includes('class="endpoint'))
				.map(([, attributes, text]) => /aria-label="([^"]*)"/.exec(attributes)?.[1] ?? visibleText(text));
			for (const name of names) expect(name).toContain(ch.title);
			const preview = [...body.matchAll(/<button[^>]*aria-label="Run a dry-run preview on [^"]*"[^>]*>/g)];
			expect(preview.map(([tag]) => /\sdisabled(?=[\s=>])/.test(tag))).toEqual(active ? [ch.moderationDryRunUsed] : []);
		})
	);
});

test('a box shows the person’s unsaved choice, and the server’s row when there is none', () => {
	fc.assert(
		fc.property(channel, fc.option(fc.boolean()), fc.option(fc.boolean()), (ch, lgbtqia, women) => {
			resetState();
			Object.assign(overview.state, { protectLgbtqia: lgbtqia, protectWomen: women });
			const body = draw(ch);
			expect(checked(box(body, 'protectLgbtqia'))).toBe(lgbtqia ?? ch.protectLgbtqia === 1);
			expect(checked(box(body, 'protectWomen'))).toBe(women ?? ch.protectWomen === 1);
		})
	);
});

test('the reply section reports the recheck’s own state and shortfall', () => {
	fc.assert(
		fc.property(channel, role, fc.constantFrom('paused-quota-today' as const, null), (ch, orgRole, replyPause) => {
			resetState();
			const body = withoutHtmlComments(render(overview.Component, { props: { data: { ...pageData(ch, orgRole), replyPause }, form: null } as never }).body);
			const tag = /<p[^>]*data-state="[^"]*"[^>]*>/.exec(body)![0];
			const state = replyCheckStatus(ch, new Date().toISOString(), replyPause);
			expect(tag).toContain(`data-state="${state}"`);
			const shortfall = replyCheckShortfall(ch);
			expect(/data-shortfall="(\d+)"/.exec(tag)?.[1]).toBe(shortfall > 0 ? String(shortfall) : undefined);
			if (orgRole !== 'owner') return;
			expect(checked(box(body, 'enabled'))).toBe(state !== 'off');
			// The unticked value comes after the box: the action reads the first one.
			const inner = forms(body).find((form) => form.action === 'setModerateReplies')!.inner;
			expect(all(/name="enabled" value="(\w+)"/g, inner)).toEqual(['true', 'false']);
		})
	);
});

test('a running scan or preview is announced for as long as the server says so', () => {
	fc.assert(
		fc.property(channel, (ch) => {
			resetState();
			const statuses = (over: Partial<Channel>) => announced(draw({ ...ch, scanning: false, dryRunScanning: false, ...over }), 'status');
			const quiet = statuses({});
			// Nothing scans a paused channel; a saved preview window outlives the pause.
			expect(statuses({ scanning: true }).length).toBe(quiet.length + ch.active);
			const preview = (active: number) => announced(draw({ ...ch, active, scanning: false, dryRunScanning: true }), 'status').at(-1);
			expect(statuses({ dryRunScanning: true }).length).toBe(quiet.length + 1);
			expect(preview(1)).not.toBe(preview(0));
		})
	);
});

test('a failed action shows its message where the person can act on it', () => {
	fc.assert(
		fc.property(
			channel,
			role,
			fc.constantFrom('pause', 'protections', 'history', 'dryRun', 'replies', 'disconnect'),
			phrase.map((text) => `failed ${text}`),
			fc.constantFrom('purchase', 'key', undefined),
			(ch, orgRole, scope, error, historyAccess) => {
				resetState();
				const body = draw(ch, orgRole, { scope, channelId: ch.id, error, ...(scope === 'history' && historyAccess ? { historyAccess } : {}) });
				const scanControl = scope === 'history' || scope === 'dryRun';
				const shown = !(scanControl && ch.active === 0) && !(scope === 'disconnect' && orgRole === 'member');
				const alerts = announced(body, 'alert').filter((text) => text.includes(error));
				// Pause renders its control once for narrow and once for wide screens.
				expect(alerts.length).toBe(shown ? (scope === 'pause' ? 2 : 1) : 0);
				const links = all(/<a href="(\/usage|\/org)"/g, body);
				const help = historyAccess === 'purchase' ? ['/usage'] : historyAccess === 'key' ? ['/org'] : [];
				expect(links).toEqual(shown && scope === 'history' ? help : []);
				// A refused history scan still leaves the preview on offer.
				if (scope === 'history' && ch.active === 1 && !ch.moderationDryRunUsed) expect(forms(body).map((form) => form.action)).toContain('dryRun');
				if (scope === 'dryRun' && ch.active === 1 && historyAccess === undefined) expect(announced(body, 'status').some((text) => text.includes('would be acted on'))).toBe(false);
			}
		)
	);
});

test('a finished action reports what happened', () => {
	const months = fc.constantFrom(...HISTORY_MONTH_PRESETS);
	const counts = fc.record({ fetched: fc.integer({ min: 100, max: 299 }), acted: fc.integer({ min: 300, max: 599 }), queued: fc.integer({ min: 600, max: 999 }) });
	fc.assert(
		fc.property(channel, months, counts, fc.constantFrom('partial', 'background', 'capped', 'handleLookupError'), (generated, window, found, extra) => {
			resetState();
			const ch = { ...generated, active: 1, scanning: false, dryRunScanning: false };
			const history = announced(draw(ch, 'owner', { ok: true, scope: 'history', months: window }), 'status');
			expect(history.some((text) => text.includes(window === 1 ? '1 month' : `${window} months`))).toBe(true);

			const result = { ok: true, scope: 'dryRun', months: window, ...found };
			const body = draw(ch, 'owner', result);
			const report = announced(body, 'status').find((text) => text.includes(String(found.fetched)))!;
			expect(report).toContain(String(found.acted));
			expect(report).toContain(String(found.queued));
			expect(body).toContain(`href="/channels/${ch.id}/log"`);
			const flagged = draw(ch, 'owner', { ...result, [extra]: true });
			if (extra === 'handleLookupError') expect(announced(flagged, 'alert')).toContain(runFailureAction('handles'));
			else expect(announced(flagged, 'status').find((text) => text.includes(String(found.fetched)))!.length).toBeGreaterThan(report.length);

			// A skipped run claims no counts.
			const skipped = announced(draw(ch, 'owner', { ...result, skipped: true }), 'status');
			expect(skipped.some((text) => text.includes(String(found.fetched)))).toBe(false);
		})
	);
});

test('a preview attempt that used the free run disables the button', () => {
	fc.assert(
		fc.property(channel, fc.constantFrom('attempted', 'dryRunUsed'), (generated, field) => {
			resetState();
			const body = draw({ ...generated, active: 1, moderationDryRunUsed: false }, 'owner', { scope: 'dryRun', [field]: true, error: 'failed' });
			expect(body).toMatch(/<button[^>]*disabled[^>]*aria-label="Run a dry-run preview on /);
			expect(forms(body).map((form) => form.action)).not.toContain('dryRun');
		})
	);
});

test('the preview button stays disabled while the preview runs', async () => {
	await fc.assert(
		fc.asyncProperty(channel, async (generated) => {
			const ch = { ...generated, active: 1, moderationDryRunUsed: false };
			const disabled = (running: boolean) => {
				resetState();
				overview.state.dryRunPending = running;
				return /<button[^>]*disabled[^>]*aria-label="Run a dry-run preview on /.test(draw(ch));
			};
			expect([disabled(true), disabled(false)]).toEqual([true, false]);
			const submit = overview.enhanced[1];
			const done = submit() as (settled: unknown) => Promise<void>;
			expect(overview.handles.read().dryRunPending).toBe(true);
			await done({ update: async () => {} });
			expect(overview.handles.read().dryRunPending).toBe(false);
		}),
		{ numRuns: 10 }
	);
});

// ── saving the protection boxes ────────────────────────────────────────

type Row = { protectLgbtqia: boolean; protectWomen: boolean };
const row = fc.record({ protectLgbtqia: fc.boolean(), protectWomen: fc.boolean() });
const event = fc.oneof(
	{ weight: 5, arbitrary: fc.record({ kind: fc.constant('toggle' as const), name: fc.constantFrom('protectLgbtqia' as const, 'protectWomen' as const) }) },
	{ weight: 4, arbitrary: fc.record({ kind: fc.constant('settle' as const), ok: fc.boolean(), fresh: fc.boolean() }) },
	{ weight: 2, arbitrary: fc.record({ kind: fc.constant('refresh' as const) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant('elsewhere' as const), row }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant('wait' as const), ms: fc.constantFrom(1_000, INTENT_RELEASE_MS) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant('navigate' as const), row }) }
);

test('the boxes keep the person’s choice while it saves, send one save at a time, and always end on the server’s row', async () => {
	await fc.assert(
		fc.asyncProperty(channel, row, fc.array(event, { maxLength: 20, size: 'max' }), async (generated, start, events) => {
			resetState();
			vi.clearAllTimers();
			let server: Row = { ...start };
			const data = pageData(generated, 'owner');
			const load = (from: Row) => Object.assign(data.ch, { protectLgbtqia: Number(from.protectLgbtqia), protectWomen: Number(from.protectWomen) });
			load(server);
			const loaded = (): Row => ({ protectLgbtqia: data.ch.protectLgbtqia === 1, protectWomen: data.ch.protectWomen === 1 });
			const shown = (): Row => {
				const state = overview.handles.read();
				return { protectLgbtqia: state.lgbtqiaChecked as boolean, protectWomen: state.womenChecked as boolean };
			};
			let saving: { sent: Row; done: (settled: unknown) => Promise<void> } | null = null;
			overview.state.protectionsForm = {
				requestSubmit: () => {
					expect(saving).toBeNull();
					const sent = shown();
					saving = { sent, done: overview.enhanced[0]() as (settled: unknown) => Promise<void> };
				}
			};
			void render(overview.Component, { props: { data, form: null } as never }).body;
			const effects = [...overview.effects];
			const flush = () => effects.forEach((run) => run());
			flush();

			// The boxes the person has chosen since nothing was being saved.
			const chosen = new Set<keyof Row>();

			async function settle(ok: boolean, fresh: boolean) {
				const { sent, done } = saving!;
				saving = null;
				if (ok) server = sent;
				const before = shown();
				const queued = overview.handles.read().protectionsQueued;
				await done({ result: { type: ok ? 'success' : 'failure' }, update: async () => void (fresh && load(server)) });
				flush();
				const next = saving as { sent: Row } | null;
				// A choice made mid-save goes out next, exactly as it was on screen.
				if (queued) expect(next?.sent).toEqual(before);
				else {
					expect(next).toBeNull();
					// A save that failed shows the row again; one that worked keeps showing what the person chose.
					if (!ok) expect(shown()).toEqual(loaded());
					else for (const name of chosen) expect(shown()[name]).toBe(sent[name]);
				}
			}

			for (const step of events) {
				if (saving === null) chosen.clear();
				const before = shown();
				const busy = saving !== null;
				if (step.kind === 'toggle') {
					const value = !before[step.name];
					chosen.add(step.name);
					// A choice made mid-save is sent with the other box as it stood, so that one is held too.
					if (busy) chosen.add('protectLgbtqia').add('protectWomen');
					overview.handles.protectionChanged({ currentTarget: { name: step.name, checked: value } });
					flush();
					expect(shown()).toEqual({ ...before, [step.name]: value });
					expect(saving).not.toBeNull();
					if (!busy) expect((saving as unknown as { sent: Row }).sent).toEqual(shown());
				} else if (step.kind === 'settle') {
					if (saving) await settle(step.ok, step.fresh);
				} else if (step.kind === 'navigate') {
					if (saving) continue;
					server = step.row;
					data.ch.id = `${data.ch.id}x`;
					load(server);
					flush();
					expect(shown()).toEqual(server);
				} else {
					if (step.kind === 'refresh') load(server);
					else if (step.kind === 'elsewhere') {
						server = step.row;
						load(server);
					} else await vi.advanceTimersByTimeAsync(step.ms);
					flush();
					// Only the person moves a box they chose while its save is on its way.
					if (busy) for (const name of chosen) expect(shown()[name]).toBe(before[name]);
					else if (step.kind === 'wait' && step.ms >= INTENT_RELEASE_MS) expect(shown()).toEqual(loaded());
				}
			}

			while (saving) await settle(true, false);
			load(server);
			await vi.advanceTimersByTimeAsync(INTENT_RELEASE_MS);
			flush();
			expect(shown()).toEqual(server);
		}),
		{ numRuns: 300 }
	);
});
