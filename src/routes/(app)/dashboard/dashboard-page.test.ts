// The dashboard page for any set of channels: what it totals, what each row says about its channel,
// and where each row leads.
import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import CommentPile from '$lib/CommentPile.svelte';
import DryRunDeploymentBanner from '$lib/DryRunDeploymentBanner.svelte';
import EmptyState from '$lib/EmptyState.svelte';
import Ticker from '$lib/Ticker.svelte';
import { relativeTime } from '$lib/relative-time';
import { runFailureAction } from '$lib/runHealth';
import * as toneLevels from '$lib/toneLevels';
import { NOW, past, word } from '../../../../tests/support/channelData';
import { compileComponent } from '../../../../tests/support/compileComponent';
import { visibleText, withoutHtmlComments } from '../../blogs/article-text';

const went: string[] = [];
const dashboard = compileComponent(new URL('./+page.svelte', import.meta.url), {
	modules: {
		'$app/navigation': { goto: (href: string) => went.push(href) },
		'$lib/DryRunDeploymentBanner.svelte': { default: DryRunDeploymentBanner },
		'$lib/CommentPile.svelte': { default: CommentPile },
		'$lib/EmptyState.svelte': { default: EmptyState },
		'$lib/Ticker.svelte': { default: Ticker },
		'$lib/auto-refresh.svelte': { autoRefresh: () => {} },
		'$lib/relative-time': { relativeTime },
		'$lib/runHealth': { runFailureAction },
		'$lib/toneLevels': toneLevels
	}
});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(NOW));
	went.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

const STATUSES = ['pending', 'held', 'rejected', 'deleted', 'approved'] as const;
const count = fc.oneof(fc.constant(0), fc.constant(1), fc.integer({ min: 2, max: 90 }));
const channel = fc.record({
	id: fc.stringMatching(/^UC[A-Za-z0-9]{8}$/),
	title: word.map((name) => `The ${name} show`),
	lastRunAt: fc.option(past),
	lastRunStatus: fc.constantFrom('success', 'failed', null),
	lastSuccessAt: fc.option(past),
	lastRunError: fc.oneof(fc.constantFrom('quota', 'token', 'credits', 'scoring', 'timeout', 'handles', null), word.map((detail) => `provider-said-${detail}`)),
	active: fc.constantFrom(0, 1),
	toneLevel: fc.constantFrom(1, 2),
	counts: fc.record({ pending: count, held: count, rejected: count, deleted: count, approved: count }),
	banned: count
});
type Channel = typeof channel extends fc.Arbitrary<infer T> ? T : never;
const list = fc.uniqueArray(channel, { selector: (one) => one.id, maxLength: 4 });

function loaded(chs: Channel[]) {
	return {
		chs: chs.map(({ counts: _counts, banned: _banned, ...ch }) => ({ ...ch, scanning: false, cursor: null })),
		stats: chs.flatMap((ch) => STATUSES.filter((status) => ch.counts[status] > 0).map((status) => ({ channelId: ch.id, status, n: ch.counts[status] }))),
		bans: chs.filter((ch) => ch.banned > 0).map((ch) => ({ channelId: ch.id, n: ch.banned })),
		maintenance: false,
		orgRole: 'owner',
		dryRunDeployment: false
	};
}

const draw = (data: unknown) => withoutHtmlComments(render(dashboard.Component, { props: { data } as never }).body);
const rowsOf = (body: string) => (/<tbody[^>]*>([\s\S]*)<\/tbody>/.exec(body)?.[1] ?? '').split(/<tr\b/).slice(1);
const cells = (row: string) => [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((match) => match[1]);
const text = (html: string) => visibleText(html).replace(/\s+/g, ' ').trim();
const numbers = (html: string) => (text(html).match(/\d+/g) ?? []).map(Number);
const element = (body: string, name: string) => new RegExp(`<(\\w+) class="${name}[^"]*"[^>]*>([\\s\\S]*?)</\\1>`).exec(body)![2];

test('the header totals every channel and claims as protected only those whose last check worked', () => {
	fc.assert(
		fc.property(list, (chs) => {
			const body = draw(loaded(chs));
			const total = (of: (ch: Channel) => number) => chs.reduce((sum, ch) => sum + of(ch), 0);
			const pending = total((ch) => ch.counts.pending);
			const shown = [...body.matchAll(/<span class="stat-value([^"]*)"[^>]*><span class="mono[^"]*">(\d+)<\/span>/g)];
			expect(shown.map((match) => Number(match[2]))).toEqual([pending, total((ch) => ch.counts.rejected), total((ch) => ch.counts.approved), total((ch) => ch.banned)]);
			expect(/\baccent\b/.test(shown[0][1])).toBe(pending > 0);
			expect(numbers(element(body, 'ledger-head'))).toEqual([chs.length]);
			expect(body.includes('class="pile')).toBe(chs.length > 0);
			expect(body.includes('class="empty')).toBe(chs.length === 0);

			const headline = element(body, 'door-headline');
			const subline = element(body, 'door-subline');
			if (pending > 0) {
				expect(numbers(headline)).toEqual([pending]);
				expect(numbers(subline)).toEqual([pending]);
				return;
			}
			const running = chs.filter((ch) => ch.active !== 0);
			const worked = running.filter((ch) => ch.lastRunStatus === 'success').length;
			const failed = running.filter((ch) => ch.lastRunStatus === 'failed').length;
			const paused = chs.length - running.length;
			const unchecked = running.length - worked - failed;
			const rest = [failed, paused, unchecked].filter((n) => n > 0);
			expect(numbers(subline)).toEqual(rest.length ? [worked, chs.length, ...rest] : [chs.length]);
		}),
		{ numRuns: 200 }
	);
});

test('each row shows its own channel’s counts and its one true state', () => {
	fc.assert(
		fc.property(list, (chs) => {
			const body = draw(loaded(chs));
			const rows = rowsOf(body);
			expect(rows).toHaveLength(chs.length);
			chs.forEach((ch, index) => {
				const row = rows[index];
				const [name, status, ...rest] = cells(row);
				expect(row).toContain('tabindex="0"');
				expect(/aria-label="([^"]*)"/.exec(row)![1]).toContain(ch.title);
				expect(name).toContain(`href="/channels/${ch.id}"`);
				expect(text(name)).toContain(ch.id);
				expect(rest.slice(0, 5).map((cell) => Number(text(cell)))).toEqual(STATUSES.map((one) => ch.counts[one]));
				expect(rest[5]).toContain(ch.toneLevel === 2 ? '/ackchyually.gif' : '/edge-lord.jpg');
				expect(text(rest[6])).toBe(ch.lastRunAt ? relativeTime(ch.lastRunAt) : 'never');

				const failed = ch.active !== 0 && ch.lastRunStatus === 'failed';
				const state = ch.active === 0 ? 'unchecked' : failed ? 'failed' : ch.lastRunStatus === 'success' ? 'protected' : 'unchecked';
				expect([...status.matchAll(/\b(failed|protected|unchecked)-label\b/g)].map((match) => match[1])).toEqual([state]);
				const link = /<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(status);
				expect(link?.[1]).toBe(ch.counts.pending > 0 ? `/channels/${ch.id}/queue` : undefined);
				if (link) expect(numbers(link[2])).toEqual([ch.counts.pending]);
				const notes = [...status.matchAll(/<span class="status-sub[^"]*">([\s\S]*?)<\/span>/g)].map((match) => text(match[1]));
				expect(notes).toHaveLength(ch.active === 0 ? 1 : failed ? 2 : ch.counts.pending > 0 ? 0 : 1);
				if (failed) {
					expect(notes[0]).toBe(runFailureAction(ch.lastRunError));
					expect(notes[1]).toContain(ch.lastSuccessAt ? relativeTime(ch.lastSuccessAt) : 'never');
				}
				// Only the safe message for a failure ever reaches the page.
				expect(body).not.toContain('provider-said-');
			});
		}),
		{ numRuns: 200 }
	);
});

test('paused, failed, protected and unchecked channels each read differently, as do the two sensitivities', () => {
	fc.assert(
		fc.property(channel, (ch) => {
			const cellsFor = (over: Partial<Channel>) => cells(rowsOf(draw(loaded([{ ...ch, ...over }])))[0]);
			const label = (over: Partial<Channel>) => text(/<span class="caps-label[^"]*">([\s\S]*?)<\/span>/.exec(cellsFor(over)[1])![1]);
			const labels = [label({ active: 0 }), ...(['failed', 'success', null] as const).map((lastRunStatus) => label({ active: 1, lastRunStatus }))];
			expect(new Set(labels).size).toBe(4);
			expect(text(cellsFor({ toneLevel: 1 })[7])).not.toBe(text(cellsFor({ toneLevel: 2 })[7]));
		}),
		{ numRuns: 20 }
	);
});

test('a row opens its own channel by click or Enter, and the queue link keeps the row out of it', () => {
	fc.assert(
		fc.property(list, fc.constantFrom('Enter', ' ', 'Tab', 'a', 'ArrowDown'), (chs, key) => {
			draw(loaded(chs));
			const listeners = [...dashboard.listeners];
			for (const ch of chs) {
				const [click, keydown] = listeners.splice(0, 2);
				expect([click.type, keydown.type]).toEqual(['click', 'keydown']);
				went.length = 0;
				click.handle({});
				keydown.handle({ key });
				expect(went).toEqual([`/channels/${ch.id}`, ...(key === 'Enter' ? [`/channels/${ch.id}`] : [])]);
				if (ch.counts.pending === 0) continue;
				let stopped = false;
				went.length = 0;
				listeners.shift()!.handle({ stopPropagation: () => (stopped = true) });
				expect([stopped, went]).toEqual([true, []]);
			}
			expect(listeners).toEqual([]);
		})
	);
});

test('the page offers connecting and nothing destructive, warns on a dry-run deployment, and in an outage offers nothing', () => {
	fc.assert(
		fc.property(list, fc.boolean(), fc.boolean(), (chs, dryRunDeployment, maintenance) => {
			const body = draw(maintenance ? { chs: [], stats: [], bans: [], maintenance, orgRole: null } : { ...loaded(chs), dryRunDeployment });
			expect(body).not.toContain('<form');
			expect(body.includes('href="/api/auth/google"')).toBe(!maintenance);
			expect(body.includes('data-testid="dry-run-deployment-banner"')).toBe(!maintenance && dryRunDeployment);
			if (maintenance) {
				expect(body).toContain('role="alert"');
				expect(body).not.toContain('<a ');
			}
		}),
		{ numRuns: 40 }
	);
});
