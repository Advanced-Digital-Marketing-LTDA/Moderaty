// The two-stop sensitivity switch: what it says, how it is operated, and how it saves. The component
// runs against state the test holds, so saving can be played through as a browser would.
import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { INTENT_RELEASE_MS, armIntentRelease } from '$lib/intentRelease';
import { persistOutcome } from '$lib/sensitivityPersist';
import * as toneLevels from '$lib/toneLevels';
import { compileComponent } from '../../tests/support/compileComponent';
import { visibleText, withoutHtmlComments } from '../routes/blogs/article-text';

const toggle = compileComponent(new URL('./SensitivitySwitch.svelte', import.meta.url), {
	values: ['selected', 'dirty', 'saveError', 'submitting', 'queuedSubmit', 'appliedNow', 'appliedFading', 'dragging', 'formEl', 'trackEl'],
	derived: ['selectedValue'],
	props: ['level'],
	modules: {
		'$app/forms': { enhance: () => {} },
		'$lib/intentRelease': { armIntentRelease },
		'$lib/sensitivityPersist': { persistOutcome },
		'$lib/toneLevels': toneLevels
	}
});

const DEBOUNCE_MS = 800;
const APPLIED_MS = 1_750;
// The track the pointer is measured against: its middle is at x = 200.
const track = { getBoundingClientRect: () => ({ left: 100, width: 200 }) };

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

const channelId = fc.stringMatching(/^UC[A-Za-z0-9]{8}$/);
const title = fc.stringMatching(/^[a-z]{3,10}$/).map((word) => `The ${word} show`);
const level = fc.constantFrom(1 as const, 2 as const);

function draw(props: { channelId: string; channelTitle: string; level: number }, state: Record<string, unknown> = {}) {
	Object.assign(toggle.state, { selected: undefined, dirty: false, saveError: null, submitting: false, queuedSubmit: false, appliedNow: false, appliedFading: false, dragging: false, formEl: undefined, trackEl: track, ...state });
	return withoutHtmlComments(render(toggle.Component, { props }).body);
}

const hidden = (body: string) => Object.fromEntries([...body.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((match) => [match[1], match[2]]));
const announced = (body: string, role: 'alert' | 'status') => new RegExp(`<(\\w+)[^>]*role="${role}"[^>]*>([\\s\\S]*?)</\\1>`).exec(body)?.[2];

test('the switch shows its level to the eye, to a screen reader and in what it posts', () => {
	fc.assert(
		fc.property(channelId, title, fc.integer({ min: -3, max: 5 }), (id, name, stored) => {
			const body = draw({ channelId: id, channelTitle: name, level: stored });
			// Anything that is not the strict level is the other one.
			const strict = stored === toneLevels.TONE_LEVEL_OMNI_AND_TONE;
			const slider = /<div[^>]*role="slider"[^>]*>/.exec(body)![0];
			expect(slider).toContain('tabindex="0"');
			expect(slider).toContain(name);
			expect(slider).toContain('aria-valuemin="0"');
			expect(slider).toContain('aria-valuemax="100"');
			expect(slider).toContain(`aria-valuenow="${strict ? 100 : 0}"`);
			const stop = visibleText(/<span class="mode-stop[^"]*">([\s\S]*?)<\/span>/.exec(body)![1]).trim();
			const mode = /<span class="caps-label mode-name[^"]*">([\s\S]*?)<\/span>/.exec(body)?.[1];
			const spoken = /aria-valuetext="([^"]*)"/.exec(slider)![1];
			// The mode name is read out, and printed only where it adds to the stop's label.
			expect(spoken).toBe(mode === undefined ? stop : visibleText(mode).trim());
			expect(mode === undefined).toBe(spoken === stop);
			expect(hidden(body)).toEqual({ channelId: id, toneLevel: strict ? '2' : '1' });
			expect(body).toContain('action="?/setToneLevel"');
			const ends = [...body.matchAll(/(<button[^>]*class="endpoint (chill|strict)[^"]*"[^>]*>)([\s\S]*?)<\/button>/g)];
			expect(ends.filter(([, tag]) => /\binactive\b/.test(tag)).map((match) => match[2])).toEqual([strict ? 'chill' : 'strict']);
			const words = (text: string) => text.toLowerCase().match(/[a-z]+/g)!;
			for (const [, tag, , inner] of ends) {
				// A button's spoken name carries the words printed on it.
				const label = words(/aria-label="([^"]*)"/.exec(tag)![1]);
				for (const word of words(visibleText(inner))) expect(label).toContain(word);
			}
			expect(announced(body, 'alert')).toBeUndefined();
			expect(announced(body, 'status')).toBeUndefined();
		})
	);
});

test('a failed save is shown as an alert and a finished one as a status', () => {
	fc.assert(
		fc.property(channelId, title, level, fc.stringMatching(/^[a-z]{5,20}$/), (id, name, at, message) => {
			const props = { channelId: id, channelTitle: name, level: at };
			expect(announced(draw(props, { saveError: message }), 'alert')).toContain(message);
			const applied = announced(draw(props, { appliedNow: true }), 'status');
			expect(applied && visibleText(applied).trim()).toBeTruthy();
		})
	);
});

type Input =
	| { by: 'button'; end: 1 | 2 }
	| { by: 'key'; key: string }
	| { by: 'track'; x: number }
	| { by: 'drag'; x: number };

const KEYS: Record<string, 1 | 2> = { ArrowRight: 2, ArrowUp: 2, End: 2, ArrowLeft: 1, ArrowDown: 1, Home: 1 };
const x = fc.integer({ min: 0, max: 400 });
const input: fc.Arbitrary<Input> = fc.oneof(
	fc.record({ by: fc.constant('button' as const), end: level }),
	fc.record({ by: fc.constant('key' as const), key: fc.constantFrom(...Object.keys(KEYS), 'Enter', 'Tab', ' ', 'a') }),
	fc.record({ by: fc.constant('track' as const), x }),
	fc.record({ by: fc.constant('drag' as const), x })
);

/** Operates the switch and says which level that asked for, if any. */
function operate(one: Input): 1 | 2 | undefined {
	const on = (type: string) => toggle.listeners.filter((listener) => listener.type === type);
	const side = (at: number) => (at < 200 ? 1 : 2);
	let prevented = false;
	const preventDefault = () => (prevented = true);
	if (one.by === 'button') {
		const [chill, , strict] = on('click');
		(one.end === 1 ? chill : strict).handle({});
		return one.end;
	}
	if (one.by === 'key') {
		on('keydown')[0].handle({ key: one.key, preventDefault });
		expect(prevented).toBe(one.key in KEYS);
		return KEYS[one.key];
	}
	if (one.by === 'track') {
		on('click')[1].handle({ clientX: one.x });
		return side(one.x);
	}
	on('pointerdown')[0].handle({ pointerId: 1, preventDefault, currentTarget: { setPointerCapture: () => {} } });
	on('pointermove')[0].handle({ clientX: one.x });
	on('pointerup')[0].handle({});
	return side(one.x);
}

test('every way of operating the switch picks the level it points at, and nothing else moves it', () => {
	fc.assert(
		fc.property(level, fc.array(input, { minLength: 1, maxLength: 6 }), (start, inputs) => {
			draw({ channelId: 'UC1', channelTitle: 't', level: start });
			let expected: 1 | 2 = start;
			for (const one of inputs) {
				expected = operate(one) ?? expected;
				expect(toggle.handles.read().selectedValue).toBe(expected);
			}
			vi.clearAllTimers();
		})
	);
});

test('a knob being dragged ignores a stray click on the track, and a pointer just passing over does not drag', () => {
	fc.assert(
		fc.property(level, x, (start, at) => {
			draw({ channelId: 'UC1', channelTitle: 't', level: start }, { dragging: true });
			toggle.listeners.filter((one) => one.type === 'click')[1].handle({ clientX: at });
			expect(toggle.handles.read().selectedValue).toBe(start);
			draw({ channelId: 'UC1', channelTitle: 't', level: start });
			toggle.listeners.find((one) => one.type === 'pointermove')!.handle({ clientX: at });
			expect(toggle.handles.read().selectedValue).toBe(start);
			vi.clearAllTimers();
		})
	);
});

const event = fc.oneof(
	{ weight: 5, arbitrary: fc.record({ kind: fc.constant('choose' as const), to: level }) },
	{ weight: 4, arbitrary: fc.record({ kind: fc.constant('wait' as const), ms: fc.constantFrom(100, DEBOUNCE_MS - 1, DEBOUNCE_MS, APPLIED_MS, INTENT_RELEASE_MS) }) },
	{ weight: 4, arbitrary: fc.record({ kind: fc.constant('settle' as const), ok: fc.boolean(), fresh: fc.boolean(), why: fc.stringMatching(/^[a-z]{8,12}$/) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant('refresh' as const) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant('elsewhere' as const), to: level }) }
);

test('the newest choice is what gets saved, one save at a time, and the knob ends on what the server holds', async () => {
	await fc.assert(
		fc.asyncProperty(level, fc.array(event, { maxLength: 24, size: 'max' }), async (start, events) => {
			vi.clearAllTimers();
			let server: 1 | 2 = start;
			let loaded: 1 | 2 = start;
			let saving: { sent: 1 | 2; done: (settled: unknown) => Promise<void> } | null = null;
			/** A choice not yet sent, and when it was made. */
			let waiting: { to: 1 | 2; at: number } | null = null;
			const read = () => toggle.handles.read();
			const shown = () => read().selectedValue as 1 | 2;

			draw({ channelId: 'UC1', channelTitle: 't', level: start }, {
				formEl: {
					requestSubmit: () => {
						expect(saving).toBeNull();
						// Sent only once the person has stopped flipping, and it is their last flip.
						expect(Date.now() - waiting!.at).toBeGreaterThanOrEqual(DEBOUNCE_MS);
						expect(shown()).toBe(waiting!.to);
						saving = { sent: shown(), done: toggle.enhanced[0]() as (settled: unknown) => Promise<void> };
						waiting = null;
					}
				}
			});
			const effects = [...toggle.effects];
			const flush = () => {
				for (const run of effects) run();
			};
			const load = () => {
				loaded = server;
				toggle.handles.set_level(loaded);
			};
			const pass = async (ms: number) => {
				await vi.advanceTimersByTimeAsync(ms);
				flush();
			};
			async function settle(ok: boolean, fresh: boolean, why = 'no answer') {
				const { sent, done } = saving!;
				saving = null;
				if (ok) server = sent;
				const before = { shown: shown(), applied: read().appliedNow };
				await done({ result: ok ? { type: 'success' } : { type: 'failure', data: { error: why } }, update: async () => void (fresh && load()) });
				flush();
				if (waiting) {
					// The answer is about an older choice: it changes nothing on screen.
					expect([shown(), read().appliedNow, read().saveError]).toEqual([before.shown, before.applied, null]);
				} else if (ok) {
					expect([shown(), read().appliedNow, read().saveError]).toEqual([sent, true, null]);
				} else {
					expect(shown()).toBe(loaded);
					// The person is told what went wrong.
					expect(read().saveError).toContain(why);
				}
			}
			flush();

			for (const step of events) {
				const before = shown();
				const held = saving !== null || waiting !== null;
				if (step.kind === 'choose') {
					operate({ by: 'button', end: step.to });
					flush();
					expect(shown()).toBe(step.to);
					if (step.to !== before) {
						waiting = { to: step.to, at: Date.now() };
						expect(read().saveError).toBeNull();
					}
				} else if (step.kind === 'settle') {
					if (saving) await settle(step.ok, step.fresh, step.why);
				} else {
					if (step.kind === 'elsewhere') server = step.to;
					if (step.kind !== 'wait') load();
					const ms = step.kind === 'wait' ? step.ms : 0;
					const idle = saving === null;
					await pass(ms);
					// A pause with no save running sends whatever was chosen.
					if (idle && ms >= DEBOUNCE_MS) expect(waiting).toBeNull();
					// Nothing but the person moves a knob that is waiting to be saved.
					if (held) expect(shown()).toBe(before);
					else if (ms >= INTENT_RELEASE_MS) expect(shown()).toBe(loaded);
					if (ms >= APPLIED_MS) expect(read().appliedNow).toBe(false);
				}
			}

			while (saving || waiting) {
				if (saving) await settle(true, false);
				else {
					await pass(DEBOUNCE_MS);
					expect(waiting).toBeNull();
				}
			}
			load();
			await pass(INTENT_RELEASE_MS);
			expect(shown()).toBe(server);
		}),
		{ numRuns: 300 }
	);
});
