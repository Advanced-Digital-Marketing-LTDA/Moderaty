import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as fc from 'fast-check';
import { compile, parse } from 'svelte/compiler';
import { render } from 'svelte/server';
import { ModuleKind, transpileModule } from 'typescript';
import { expect, test } from 'vitest';
import * as links from '$lib/landing/links';
import { parseMarketingClick } from '$lib/analytics-policy';
import Icon from './Icon.svelte';
import LogoMark from './LogoMark.svelte';
import type Nav from './Nav.svelte';

const source = readFileSync(new URL('./Nav.svelte', import.meta.url), 'utf8');
const ast = parse(source, { modern: true });
const code = (node: unknown) => source.slice((node as { start: number }).start, (node as { end: number }).end);

// The component's open/closed flags and handlers, run against state the test holds.
const declarations = ast.instance!.content.body.flatMap((node) => (node.type === 'VariableDeclaration' ? node.declarations : []));
const flags: string[] = [];
let template = source;
for (const { id, init } of declarations.toReversed()) {
	if (id.type !== 'Identifier' || init?.type !== 'CallExpression' || init.arguments[0] === undefined || code(init.arguments[0]) !== 'false') continue;
	const at = init.arguments[0] as unknown as { start: number; end: number };
	template = `${template.slice(0, at.start)}globalThis.__menu.${id.name}${template.slice(at.end)}`;
	flags.push(id.name);
}
const outside = declarations.find((node) => node.id.type === 'Identifier' && node.id.name === 'closeToolsOnOutsideClick')!;
const escape = declarations.find((node) => node.id.type === 'Identifier' && node.id.name === 'closeToolsOnEscape')!;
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

const { outputText } = transpileModule(compile(template, { generate: 'server', runes: true }).js.code, {
	compilerOptions: { module: ModuleKind.CommonJS, esModuleInterop: false }
});
const dependencies: Record<string, unknown> = {
	'svelte/internal/server': createRequire(import.meta.url)('svelte/internal/server'),
	'./Icon.svelte': { default: Icon },
	'./LogoMark.svelte': { default: LogoMark },
	'$lib/landing/links': links
};
const exported: { default?: typeof Nav } = {};
new Function('require', 'exports', outputText)((id: string) => {
	if (!(id in dependencies)) throw new Error(`Unexpected navigation import: ${id}`);
	return dependencies[id];
}, exported);

function draw(state: State) {
	(globalThis as unknown as { __menu: State }).__menu = state;
	return render(exported.default!).body;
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

				if (action === 'escape' || action === 'other-key') run(code(escape.init), state, { key: action === 'escape' ? 'Escape' : 'Enter' });
				else if (action === 'click-inside' || action === 'click-outside') run(code(outside.init), state, { target: action === 'click-inside' ? inside : {} });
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

test('the compact menu leads everywhere the desktop bar does, and reports its clicks as its own', () => {
	const all = { open: true, toolsOpen: true, mobileToolsOpen: true };
	const body = draw(all);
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
});
