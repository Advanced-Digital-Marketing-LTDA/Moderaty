// Compiles a Svelte component for server rendering with chosen state and imports, so a test can
// stand in for the browser: give the component's variables a value, render, call its handlers.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Component } from 'svelte';
import { compile, parse } from 'svelte/compiler';
import { ModuleKind, transpileModule } from 'typescript';

type Span = { start: number; end: number };
type Declarator = { id: Span & { type: string; name: string }; init?: (Span & { type: string; arguments?: Span[] }) | null };
type Script = Span & { body: { type: string; declarations?: Declarator[] }[] };

export function compileComponent(
	file: URL,
	{ values = [], functions = [], modules }: {
		/** Top-level script variables whose starting value the test supplies. */
		values?: readonly string[];
		/** Top-level functions the test calls. */
		functions?: readonly string[];
		/** What each import of the component resolves to. */
		modules: Record<string, unknown>;
	}
) {
	const source = readFileSync(file, 'utf8');
	const script = parse(source, { modern: true }).instance?.content as Script | undefined;
	if (!script) throw new Error(`${file.pathname} has no script`);
	const key = `__component_${crypto.randomUUID().replaceAll('-', '')}`;
	const state: Record<string, unknown> = {};
	const handles = {} as { read: () => Record<string, unknown> } & Record<string, (...args: unknown[]) => unknown>;
	(globalThis as Record<string, unknown>)[key] = { state, handles };

	const declarations = script.body.flatMap((node) => (node.type === 'VariableDeclaration' && node.declarations) || []);
	const edits = values.map((name) => {
		const found = declarations.find((node) => node.id.type === 'Identifier' && node.id.name === name);
		if (!found) throw new Error(`No variable named ${name} in ${file.pathname}`);
		const value = `globalThis.${key}.state.${name}`;
		if (!found.init) return { start: found.id.end, end: found.id.end, text: ` = ${value}`, after: true };
		// A rune keeps its call; only what it starts from is replaced.
		const isRune = found.init.type === 'CallExpression' && source.startsWith('$', found.init.start);
		const replaced = isRune ? found.init.arguments?.[0] : found.init;
		if (!replaced) throw new Error(`${name} starts from nothing in ${file.pathname}`);
		return { start: replaced.start, end: replaced.end, text: value, after: false };
	});
	edits.push({
		start: script.end,
		end: script.end,
		text: `;Object.assign(globalThis.${key}.handles, { ${functions.join(', ')}${functions.length ? ', ' : ''}read: () => ({ ${values.join(', ')} }) });\n`,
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
	const provided: Record<string, unknown> = { 'svelte/internal/server': createRequire(import.meta.url)('svelte/internal/server'), ...modules };
	const exported: { default?: Component<Record<string, unknown>> } = {};
	new Function('require', 'exports', outputText)((id: string) => {
		if (!(id in provided)) throw new Error(`Unexpected import in ${file.pathname}: ${id}`);
		return provided[id];
	}, exported);

	if (!exported.default) throw new Error(`${file.pathname} compiled to no component`);
	return { Component: exported.default, state, handles };
}
