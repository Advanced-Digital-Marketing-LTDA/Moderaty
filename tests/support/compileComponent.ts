// Compiles a Svelte component for server rendering with chosen state and imports, so a test can
// stand in for the browser: give the component's variables a value, render, call its handlers,
// run its effects, fire its event handlers and submit its enhanced forms. Derived values are
// recomputed on every read.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Component } from 'svelte';
import { compile, parse } from 'svelte/compiler';
import { ModuleKind, transpileModule } from 'typescript';

type Span = { start: number; end: number };
type Declarator = { id: Span & { type: string; name: string }; init?: (Span & { type: string; arguments?: Span[] }) | null };
type Statement = { type: string; declarations?: Declarator[]; expression?: { type: string; callee?: Span & { name?: string } } };
type Script = Span & { body: Statement[] };
type TemplateNode = Span & { type: string; name?: string; expression?: Span | null } & Record<string, unknown>;

/** Every node of the markup that compiling for the server would otherwise drop. */
function clientOnly(node: unknown, found: TemplateNode[] = [], parent?: TemplateNode) {
	if (Array.isArray(node)) for (const child of node) clientOnly(child, found, parent);
	else if (node && typeof node === 'object') {
		const one = node as TemplateNode;
		const listener = one.type === 'Attribute' && parent?.type === 'RegularElement' && /^on[a-z]+$/.test(one.name ?? '');
		const enhance = one.type === 'UseDirective' && one.name === 'enhance' && Boolean(one.expression);
		if (one.type === 'KeyBlock' || enhance || listener) found.push(one);
		for (const child of Object.values(one)) clientOnly(child, found, one.type ? one : parent);
	}
	return found;
}

/** The handle that gives a prop a new value. */
const assigner = (prop: string) => `set_${prop}`;

export function compileComponent(
	file: URL,
	{ values = [], derived = [], functions = [], props = [], modules }: {
		/** Top-level script variables whose starting value the test supplies. */
		values?: readonly string[];
		/** Top-level derived values the test reads. */
		derived?: readonly string[];
		/** Top-level functions the test calls. */
		functions?: readonly string[];
		/** Props the test changes after a render, as a parent would. */
		props?: readonly string[];
		/** What each import of the component resolves to. */
		modules: Record<string, unknown>;
	}
) {
	const source = readFileSync(file, 'utf8');
	const tree = parse(source, { modern: true });
	const script = tree.instance?.content as Script | undefined;
	if (!script) throw new Error(`${file.pathname} has no script`);
	const key = `__component_${crypto.randomUUID().replaceAll('-', '')}`;
	const state: Record<string, unknown> = {};
	const handles = {} as { read: () => Record<string, unknown> } & Record<string, (...args: unknown[]) => unknown>;
	/** What the last render registered: effects, `use:enhance` callbacks, event handlers and `{#key}` values. */
	const effects: (() => unknown)[] = [];
	const enhanced: ((...args: unknown[]) => unknown)[] = [];
	const keys: unknown[] = [];
	const listeners: { type: string; handle: (event: unknown) => unknown }[] = [];
	(globalThis as Record<string, unknown>)[key] = {
		state,
		handles,
		start: () => {
			effects.length = enhanced.length = keys.length = listeners.length = 0;
		},
		effect: (run: () => unknown) => effects.push(run),
		enhance: (submit: (...args: unknown[]) => unknown) => {
			enhanced.push(submit);
		},
		listen: (type: string, handle: (event: unknown) => unknown) => {
			listeners.push({ type, handle });
		},
		keyed: (value: unknown) => {
			keys.push(value);
			return '';
		}
	};

	const declarations = script.body.flatMap((node) => (node.type === 'VariableDeclaration' && node.declarations) || []);
	const edits = values.map((name) => {
		const found = declarations.find((node) => node.id.type === 'Identifier' && node.id.name === name);
		if (!found) throw new Error(`No variable named ${name} in ${file.pathname}`);
		const value = `globalThis.${key}.state.${name}`;
		if (!found.init) return { start: found.id.end, end: found.id.end, text: ` = ${value}`, after: true };
		// A rune keeps its call; only what it starts from is replaced.
		const isRune = found.init.type === 'CallExpression' && source.startsWith('$', found.init.start);
		const empty = found.init.end - 1;
		const replaced = isRune ? (found.init.arguments?.[0] ?? { start: empty, end: empty }) : found.init;
		return { start: replaced.start, end: replaced.end, text: value, after: false };
	});
	const [first] = script.body as unknown as Span[];
	edits.push({ start: first.start, end: first.start, text: `globalThis.${key}.start();\n`, after: false });
	for (const statement of script.body) {
		const callee = statement.expression?.type === 'CallExpression' ? statement.expression.callee : undefined;
		if (callee?.name === '$effect') edits.push({ start: callee.start, end: callee.end, text: `globalThis.${key}.effect`, after: false });
	}
	for (const node of clientOnly(tree.fragment)) {
		if (node.type === 'Attribute') {
			const { expression: handler } = node.value as { expression: Span };
			const type = (node.name as string).slice(2);
			edits.push({ start: node.start, end: node.end, text: `data-on${type}={globalThis.${key}.listen('${type}', ${source.slice(handler.start, handler.end)})}`, after: false });
			continue;
		}
		const { start, end } = node.expression as Span;
		const expression = source.slice(start, end);
		edits.push(node.type === 'KeyBlock'
			// The server drops a key's expression, so it is noted beside the block.
			? { start: node.start, end: node.start, text: `{@html globalThis.${key}.keyed(${expression})}`, after: false }
			: { start: node.start, end: node.end, text: `data-enhanced={globalThis.${key}.enhance(${expression})}`, after: false });
	}
	const setters = props.map((name) => `${assigner(name)}: (next) => { ${name} = next; }`);
	const read = `read: () => ({ ${[...values, ...derived].join(', ')} })`;
	edits.push({
		start: script.end,
		end: script.end,
		text: `;Object.assign(globalThis.${key}.handles, { ${[...functions, ...setters, read].join(', ')} });\n`,
		after: false
	});
	// A variable without a value may carry a type annotation, which the new value has to follow.
	for (const edit of edits.filter((one) => one.after)) {
		const end = source.indexOf(';', edit.start);
		edit.start = edit.end = end;
	}
	const template = edits.toSorted((a, b) => b.start - a.start).reduce((text, edit) => `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`, source);

	const { outputText } = transpileModule(compile(template, { generate: 'server', runes: true }).js.code, {
		compilerOptions: { module: ModuleKind.CommonJS, esModuleInterop: false }
	});
	const runtime = createRequire(import.meta.url)('svelte/internal/server') as Record<string, unknown>;
	// The server memoizes a derived value for one render; a browser recomputes it when what it reads changes.
	const live = (compute: () => unknown) => {
		let assigned: unknown;
		return (...next: unknown[]) => {
			if (next.length) [assigned] = next;
			return assigned ?? compute();
		};
	};
	const provided: Record<string, unknown> = { 'svelte/internal/server': { ...runtime, derived: live }, ...modules };
	const exported: { default?: Component<Record<string, unknown>> } = {};
	new Function('require', 'exports', outputText)((id: string) => {
		if (!(id in provided)) throw new Error(`Unexpected import in ${file.pathname}: ${id}`);
		return provided[id];
	}, exported);

	if (!exported.default) throw new Error(`${file.pathname} compiled to no component`);
	return { Component: exported.default, state, handles, effects, enhanced, listeners, keys };
}
