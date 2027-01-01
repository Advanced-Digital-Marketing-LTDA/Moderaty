import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { parse } from 'svelte/compiler';
import { render } from 'svelte/server';
import { transpileModule } from 'typescript';
import { expect, test } from 'vitest';
import * as links from '$lib/landing/links';
import { parseMarketingClick } from '$lib/analytics-policy';
import Icon from './Icon.svelte';
import LogoMark from './LogoMark.svelte';
import { compileComponent } from '../../../../tests/support/compileComponent';
import { withoutHtmlComments } from '../../../routes/blogs/article-text';

const source = readFileSync(new URL('./Nav.svelte', import.meta.url), 'utf8');
const ast = parse(source, { modern: true });
const code = (node: unknown) => source.slice((node as { start: number }).start, (node as { end: number }).end);

// The component's open/closed flags and handlers, run against state the test holds.
const declarations = ast.instance!.content.body.flatMap((node) => (node.type === 'VariableDeclaration' ? node.declarations : []));
const flags = declarations.flatMap(({ id, init }) =>
	id.type === 'Identifier' && init?.type === 'CallExpression' && init.arguments[0] !== undefined && code(init.arguments[0]) === 'false' ? [id.name] : []
);
const onWindow = ast.fragment.nodes.flatMap((node) => (node.type === 'SvelteWindow' ? node.attributes : []));
/** The handler the window calls for an event, found through its binding. */
function windowHandler(event: 'onclick' | 'onkeydown') {
	const binding = onWindow.find((one) => one.type === 'Attribute' && one.name === event);
	const value = binding?.type === 'Attribute' ? binding.value : undefined;
	const expression = typeof value === 'object' && !Array.isArray(value) ? value.expression : undefined;
	const bound = declarations.find((node) => node.id.type === 'Identifier' && expression?.type === 'Identifier' && node.id.name === expression.name);
	return code(bound?.init);
}
/** Types are stripped so the expression can run as plain script. */
const script = (expression: string) => transpileModule(`const handler = ${expression};`, {}).outputText;

type State = Record<string, unknown>;
function run(expression: string, state: State, event?: unknown) {
	new Function('state', 'event', `with (state) { ${script(expression)} handler(event); }`)(state, event);
}

type Node = { type: string; name?: string; attributes?: { name?: string; value?: unknown }[]; [key: string]: unknown };
/** Every element with a click handler, told apart by its class and whether it sits in the mobile tools panel. */
function handlers(node: unknown, within = '', found = new Map<string, string>()) {
	if (Array.isArray(node)) for (const child of node) handlers(child, within, found);
	else if (node && typeof node === 'object') {
		const element = node as Node;
		if (element.type === 'RegularElement') {
			const attribute = (name: string) => element.attributes?.find((one) => one.name === name);
			const value = attribute('class')?.value as { data?: string }[] | undefined;
			const classes = value?.[0]?.data ?? '';
			const onclick = attribute('onclick')?.value as { expression?: unknown } | { expression?: unknown }[] | undefined;
			const expression = (Array.isArray(onclick) ? onclick[0] : onclick)?.expression;
			if (expression) found.set(`${within}${classes.split(' ').at(-1)}`, code(expression));
			if (classes === 'mobile-tools-panel') within = 'panel ';
		}
		for (const child of Object.values(element)) if (child && typeof child === 'object') handlers(child, within, found);
	}
	return found;
}
const clicks = handlers(ast.fragment);

const menu = compileComponent(new URL('./Nav.svelte', import.meta.url), {
	values: flags,
	modules: {
		'./Icon.svelte': { default: Icon },
		'./LogoMark.svelte': { default: LogoMark },
		'$lib/landing/links': links
	}
});

function draw(state: State) {
	Object.assign(menu.state, state);
	return render(menu.Component).body;
}

const hrefs = (markup: string) => [...markup.matchAll(/<a [^>]*href="([^"]+)"/g)].map((match) => match[1]);
const marks = (markup: string) => [...markup.matchAll(/<a [^>]*href="([^"]+)"[^>]*data-moderaty-event="([^"]+)" data-moderaty-placement="([^"]+)"/g)];
const region = (body: string, label: 'Primary' | 'Mobile') => new RegExp(`<nav[^>]*aria-label="${label}"[^>]*>([\\s\\S]*?)</nav>`).exec(body)?.[1];
const panel = (body: string, id: string) => new RegExp(`<div id="${id}"[^>]*>([\\s\\S]*?)</div>`).exec(body)?.[1];

const ACTIONS = ['menu-btn', 'tools-toggle', 'mobile-tools-toggle', 'tools-link', 'mobile-link', 'panel mobile-link', 'escape', 'other-key', 'click-inside', 'click-outside'] as const;
/** Which control a visitor can use right now. */
const reachable = (state: State, action: (typeof ACTIONS)[number]) =>
	action === 'tools-link' ? state.toolsOpen :
	action === 'mobile-link' || action === 'mobile-tools-toggle' ? state.open :
	action === 'panel mobile-link' ? state.open && state.mobileToolsOpen : true;

test('each menu opens and closes as its controls, links, Escape and outside clicks say, and shows what it says it shows', () => {
	expect(flags.toSorted()).toEqual(['mobileToolsOpen', 'open', 'toolsOpen']);
	fc.assert(
		fc.property(fc.array(fc.constantFrom(...ACTIONS), { maxLength: 12 }), (actions) => {
			const inside = {};
			const state: State = { open: false, toolsOpen: false, mobileToolsOpen: false, toolsEl: { contains: (node: unknown) => node === inside } };
			const expected = { open: false, toolsOpen: false, mobileToolsOpen: false };
			for (const action of actions) {
				if (!reachable(state, action)) continue;
				if (action === 'menu-btn') expected.open = !expected.open;
				if (action === 'tools-toggle') expected.toolsOpen = !expected.toolsOpen;
				if (action === 'mobile-tools-toggle') expected.mobileToolsOpen = !expected.mobileToolsOpen;
				if (action === 'tools-link' || action === 'escape' || action === 'click-outside') expected.toolsOpen = false;
				if (action === 'mobile-link') expected.open = false;
				if (action === 'panel mobile-link') expected.open = expected.mobileToolsOpen = false;

				if (action === 'escape' || action === 'other-key') run(windowHandler('onkeydown'), state, { key: action === 'escape' ? 'Escape' : 'Enter' });
				else if (action === 'click-inside' || action === 'click-outside') run(windowHandler('onclick'), state, { target: action === 'click-inside' ? inside : {} });
				else run(clicks.get(action)!, state);

				expect(state).toMatchObject(expected);
				const body = draw(state);
				expect(region(body, 'Mobile') !== undefined).toBe(expected.open);
				expect(/<button[^>]*menu-btn[^>]*aria-expanded="(true|false)"/.exec(body)![1]).toBe(String(expected.open));
				expect(panel(body, 'tools-menu') !== undefined).toBe(expected.toolsOpen);
				expect(panel(body, 'tools-menu-mobile') !== undefined).toBe(expected.open && expected.mobileToolsOpen);
			}
		}),
		{ numRuns: 300 }
	);
});

test('the Moderaty mark sits before the wordmark exactly when a page asks for it', () => {
	const logo = withoutHtmlComments(render(LogoMark, { props: { size: 24 } }).body);
	fc.assert(
		fc.property(fc.boolean(), (mark) => {
			const body = render(menu.Component, { props: { mark } }).body;
			const wordmark = withoutHtmlComments(/<a href="\/#top"[^>]*>([\s\S]*?)<\/a>/.exec(body)![1]).trim();
			expect(wordmark.startsWith(logo)).toBe(mark);
			expect(wordmark.includes('<')).toBe(mark);
		})
	);
});

test('the compact menu leads everywhere the desktop bar does, and reports its clicks as its own', () => {
	const all = { open: true, toolsOpen: true, mobileToolsOpen: true };
	// The menu button's name says whether it opens or closes.
	const buttonName = (markup: string) => /<button[^>]*menu-btn[^>]*aria-label="([^\x22]+)"/.exec(markup)?.[1];
	const closed = buttonName(draw({ open: false }));
	fc.assert(
		fc.property(fc.boolean(), (mark) => {
			Object.assign(menu.state, all);
			const body = render(menu.Component, { props: { mark } }).body;
			expect(closed).toBeTruthy();
			expect(buttonName(body)).toBeTruthy();
			expect(buttonName(body)).not.toBe(closed);
			const desktop = region(body, 'Primary')!;
			const mobile = region(body, 'Mobile')!;
			expect(hrefs(mobile)).toEqual(expect.arrayContaining(hrefs(desktop)));
			expect(hrefs(panel(body, 'tools-menu-mobile')!)).toEqual(hrefs(panel(body, 'tools-menu')!));
			expect(hrefs(panel(body, 'tools-menu')!).length).toBeGreaterThan(0);
			expect(hrefs(mobile)).toContain(links.LOGIN_URL);

			const attributed = (markup: string) => marks(markup).map(([, href, name]) => `${name} ${href}`).toSorted();
			const bar = body.replace(mobile, '');
			expect(attributed(mobile)).toEqual(attributed(bar));
			expect(attributed(bar)).toEqual([`connect_click ${links.LOGIN_URL}`, 'pricing_click /pricing', `source_click ${links.GITHUB_URL}`]);
			for (const [markup, placement] of [[bar, 'nav'], [mobile, 'nav_mobile']]) {
				for (const [, , name, placed] of marks(markup)) {
					expect(placed).toBe(placement);
					expect(parseMarketingClick(name, placed)).not.toBeNull();
				}
			}
		})
	);
});
