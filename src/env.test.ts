import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { variables } from './env';

// SvelteKit 3 exposes through $env/dynamic/private only the names declared in
// src/env.ts, and an undeclared name reads as undefined with no error. This
// guard fails when source code reads a private name that is not declared, and
// when it reads the env in a way the scan cannot follow.
const srcDirectory = fileURLToPath(new URL('.', import.meta.url));
const ENV_MODULE = '$env/dynamic/private';
const UNSUPPORTED_ENV_MODULES = /\$env\/(?:static\/(?:private|public)|dynamic\/public)/;
function sourceFiles(directory: string): string[] {
	return readdirSync(directory, { recursive: true, encoding: 'utf8' })
		.filter((path) => /\.(ts|js|svelte)$/.test(path) && !/\.test\.(ts|js)$/.test(path) && !path.endsWith('.d.ts'))
		.map((path) => join(directory, path));
}

// `env` itself, `import { env as x }`, and `const x = env` (not `const x = env.Y`).
function envIdentifiers(text: string): string[] {
	const identifiers = new Set(['env']);
	for (const match of text.matchAll(/\benv\s+as\s+(\w+)/g)) identifiers.add(match[1]);
	for (const match of text.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*env\b(?!\s*[.[])/g)) identifiers.add(match[1]);
	return [...identifiers];
}

function namesRead(text: string, identifier: string): { names: string[]; computed: boolean } {
	const names: string[] = [];
	const own = `(?<![.\\w])${identifier}`;
	for (const match of text.matchAll(new RegExp(`${own}\\.([A-Z][A-Z0-9_]*)`, 'g'))) names.push(match[1]);
	for (const match of text.matchAll(new RegExp(`${own}\\[\\s*['"]([A-Z][A-Z0-9_]*)['"]\\s*\\]`, 'g'))) names.push(match[1]);
	for (const match of text.matchAll(new RegExp(`\\{([^}]*)\\}\\s*=\\s*${identifier}\\b`, 'g'))) {
		for (const part of match[1].split(',')) {
			const name = part.trim().split(/[:=\s]/)[0];
			if (/^[A-Z][A-Z0-9_]*$/.test(name)) names.push(name);
		}
	}
	return { names, computed: new RegExp(`${own}\\[\\s*(?!['"])`).test(text) };
}

type FileScan = { names: string[]; problems: string[] };

function envModuleScan(file: string, text: string): FileScan {
	const result: FileScan = { names: [], problems: [] };
	if (!text.includes(ENV_MODULE)) return result;
	for (const identifier of envIdentifiers(text)) {
		const { names, computed } = namesRead(text, identifier);
		result.names.push(...names);
		if (computed) {
			result.problems.push(`${file}: computed env lookup; read the name directly`);
		}
	}
	return result;
}

function scanFile(file: string, text: string): FileScan {
	const fromModule = envModuleScan(file, text);
	const unsupported = UNSUPPORTED_ENV_MODULES.test(text) ? [`${file}: imports an env module this guard does not scan`] : [];
	return { names: fromModule.names, problems: [...unsupported, ...fromModule.problems] };
}

function scan(directory: string): { uses: Map<string, Set<string>>; problems: string[] } {
	const uses = new Map<string, Set<string>>();
	const problems: string[] = [];
	for (const absolute of sourceFiles(directory)) {
		const file = relative(directory, absolute);
		const result = scanFile(file, readFileSync(absolute, 'utf8'));
		problems.push(...result.problems);
		for (const name of result.names) uses.set(name, (uses.get(name) ?? new Set<string>()).add(file));
	}
	return { uses, problems };
}

const envName = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,12}$/);
const local = fc.stringMatching(/^[a-z]{2,8}$/).map((word) => `x${word}`);
const IMPORT = `import { env } from '${ENV_MODULE}';\n`;
/** Every way source may read a private name and still be followed. */
const read = fc.tuple(envName, local, fc.constantFrom('dot', 'bracket', 'destructured', 'aliased', 'renamed')).map(([name, other, way]) => {
	const source = {
		dot: `${IMPORT}const ${other} = env.${name};`,
		bracket: `${IMPORT}const ${other} = env['${name}'];`,
		destructured: `${IMPORT}const { ${name}: ${other} } = env;`,
		aliased: `${IMPORT}const ${other} = env;\n${other}.${name};`,
		renamed: `import { env as ${other} } from '${ENV_MODULE}';\n${other}.${name};`
	}[way];
	return { name, source };
});

describe('src/env.ts declarations', () => {
	const { uses, problems } = scan(srcDirectory);

	it('declares every private env name the source reads', () => {
		fc.assert(
			fc.property(read, ({ name, source }) => {
				expect(scanFile('a.ts', source)).toEqual({ names: [name], problems: [] });
			})
		);
		const declared = new Set(Object.keys(variables));
		const missing = [...uses]
			.filter(([name]) => !declared.has(name))
			.map(([name, files]) => `${name} (read in ${[...files].join(', ')})`);
		expect(missing).toEqual([]);
	});

	it('reads the env only in ways the scan can follow', () => {
		const unfollowed = fc.oneof(
			local.map((key) => `${IMPORT}env[${key}];`),
			fc.constantFrom('static/private', 'static/public', 'dynamic/public').map((module) => `import { env } from '$env/${module}';`)
		);
		fc.assert(
			fc.property(unfollowed, (source) => {
				expect(scanFile('a.ts', source).problems).not.toEqual([]);
			})
		);
		expect(problems).toEqual([]);
	});

	it('finds the names it guards, so an empty scan cannot pass', () => {
		const file = fc.record({ read, ending: fc.constantFrom('.ts', '.js', '.svelte', '.test.ts', '.test.js', '.d.ts') });
		fc.assert(
			fc.property(fc.array(file, { maxLength: 5 }), (files) => {
				const directory = mkdtempSync(join(tmpdir(), 'env-scan-'));
				try {
					for (const [index, { read: { source }, ending }] of files.entries()) writeFileSync(join(directory, `f${index}${ending}`), source);
					const scanned = files.filter(({ ending }) => !ending.startsWith('.test') && ending !== '.d.ts');
					expect([...scan(directory).uses.keys()].sort()).toEqual([...new Set(scanned.map(({ read: { name } }) => name))].sort());
				} finally {
					rmSync(directory, { recursive: true, force: true });
				}
			})
		);
		// Direct reads and an aliased read
		// (operationalEvents.ts reads these two through `const identity = env`).
		for (const name of ['TURSO_DATABASE_URL', 'STRIPE_SECRET_KEY', 'MODERATY_ENVIRONMENT', 'MODERATY_RELEASE']) {
			expect(uses.has(name), name).toBe(true);
		}
		expect(uses.size).toBeGreaterThanOrEqual(29);
	});
});
