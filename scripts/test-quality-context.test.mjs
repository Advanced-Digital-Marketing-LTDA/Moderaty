import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import fc from 'fast-check';
import { afterEach, expect, test } from 'vitest';
import { collectContext } from './test-quality-context.mjs';

const repos = [];
const COLLECTOR = new URL('./test-quality-context.mjs', import.meta.url);
const WORKFLOW = new URL('../.github/workflows/test-quality-sentinel.md', import.meta.url);

const nameArb = fc.stringMatching(/^[a-z]{1,6}$/);
const textArb = fc.stringMatching(/^[a-z ]{0,16}$/);
const shaArb = fc.stringMatching(/^[a-f0-9]{40}$/);

/** Each path generator says what kind of evidence its files are; `tag` keeps two files apart. */
const paths = (category, build, ...parts) => fc.tuple(nameArb, ...parts).map(([name, ...drawn]) => ({ category, at: (tag) => build(`${name}${tag}`, ...drawn) }));
const testPathArb = paths('tests', (name, folder, kind, ending) => `${folder}/${name}.${kind}.${ending}`,
	fc.constantFrom('src', 'src/lib', 'scripts', 'e2e', 'netlify/functions'), fc.constantFrom('test', 'spec', 'pw'), fc.constantFrom('ts', 'js', 'mjs', 'cjs', 'tsx', 'mts'));
const playwrightPathArb = paths('tests', (name) => `e2e/${name}.pw.ts`);
const supportPathArb = paths('controls', (name, ending) => `e2e/support/${name}.${ending}`, fc.constantFrom('mjs', 'sql', 'ts'));
const runnerPathArb = paths('controls', (name, file) => `${name}/${file}`, fc.constantFrom('package.json', 'package-lock.json', 'vitest.config.ts', 'vite.config.ts', 'playwright.config.mjs', 'stryker.config.json', 'tsconfig.json'));
const controlPathArb = fc.oneof(supportPathArb, runnerPathArb, paths('controls', (name) => `.github/workflows/${name}.yml`));
const netlifyPathArb = paths('productionChanges', (name) => `netlify/functions/${name}.mjs`);
const migrationPathArb = paths('productionChanges', (name) => `drizzle/${name}.sql`);
const rootPathArb = paths('productionChanges', (name, build) => build(name), fc.constantFrom((name) => `${name}.config.js`, (name) => `Dockerfile.${name}`, (name) => `.env.${name}`));
const documentPathArb = paths('none', (name, folder) => `${folder}${name}.md`, fc.constantFrom('', 'docs/'));

/** Files added, deleted, edited and renamed in one pull request. */
const changesArb = (...kinds) => fc.array(fc.tuple(fc.oneof(...kinds), fc.constantFrom('added', 'deleted', 'modified', 'renamed'), textArb), { minLength: 1, maxLength: 4 })
	.map((drawn) => drawn.map(([{ category, at }, kind, text], index) => {
		const previousPath = at(`${index}`);
		const old = kind === 'added' ? null : `old ${index} ${text}\n`;
		const fresh = kind === 'deleted' ? null : kind === 'renamed' ? old : `new ${index} ${text}\n`;
		return { kind, category, previousPath, path: kind === 'renamed' ? at(`${index}-moved`) : previousPath, old, fresh };
	}));

function filesOf(changes) {
	const before = { 'unchanged.md': 'kept\n' };
	const after = {};
	for (const { kind, path, previousPath, old, fresh } of changes) {
		if (old !== null) before[previousPath] = old;
		if (fresh !== null) after[path] = fresh;
		if (kind === 'deleted' || kind === 'renamed') after[previousPath] = null;
	}
	return { before, after };
}
const fixtureOf = (changes) => {
	const { before, after } = filesOf(changes);
	return fixture(before, after);
};

const STATUS = { added: /^A$/, deleted: /^D$/, modified: /^M$/, renamed: /^R100$/ };

/** Every changed file is evidence of exactly its own kind, with both versions. */
function expectEvidence(result, changes) {
	expect(result.changed.map(({ path }) => path).sort()).toEqual(changes.map(({ path }) => path).sort());
	for (const bucket of ['tests', 'controls', 'productionChanges']) {
		const wanted = changes.filter(({ category }) => category === bucket);
		expect(result[bucket].map(({ path }) => path).sort()).toEqual(wanted.map(({ path }) => path).sort());
		for (const { kind, path, previousPath, old, fresh } of wanted) {
			const found = result[bucket].find((entry) => entry.path === path);
			expect(found).toMatchObject({ previousPath, before: old, after: fresh });
			expect(found.status).toMatch(STATUS[kind]);
			if (kind !== 'renamed') expect(found.diff).toContain(kind === 'deleted' ? `-${old}` : `+${fresh}`);
		}
	}
}

afterEach(() => repos.splice(0).forEach((repo) => rmSync(repo, { recursive: true, force: true })));

function fixture(before, after) {
	const repo = mkdtempSync(join(tmpdir(), 'sentinel-'));
	repos.push(repo);
	const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
	git('init', '--quiet');
	git('config', 'user.name', 'Sentinel fixture');
	git('config', 'user.email', 'sentinel@example.invalid');
	const write = (files) => Object.entries(files).forEach(([path, value]) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		if (value === null) rmSync(join(repo, path));
		else writeFileSync(join(repo, path), value);
	});
	write(before);
	git('add', '.');
	git('commit', '--quiet', '-m', 'base');
	const base = git('rev-parse', 'HEAD');
	write(after);
	git('add', '.');
	git('commit', '--quiet', '-m', 'candidate');
	const head = git('rev-parse', 'HEAD');
	return { repo, base, head, git };
}

test('provides full before/after evidence of a weakened TypeScript assertion and production contract', () => {
	fc.assert(
		fc.property(nameArb, textArb, textArb, textArb, (name, kept, strong, weak) => {
			const source = `export const ${name} = '${kept}';\n`;
			const f = fixture({ [`src/${name}.ts`]: source, [`src/${name}.test.ts`]: `strong ${strong}\n` }, { [`src/${name}.test.ts`]: `weak ${weak}\n` });
			const result = collectContext(f);
			expect(result.tests).toHaveLength(1);
			expect(result.tests[0]).toMatchObject({ before: `strong ${strong}\n`, after: `weak ${weak}\n` });
			expect(result.tests[0].production).toEqual([{ path: `src/${name}.ts`, before: source, after: source }]);
			expect(result.tests[0].diff).toContain(`-strong ${strong}`);
			expect(result.tests[0].diff).toContain(`+weak ${weak}`);
			expect(result.head).toBe(f.head);
		})
	);
}, 600_000);

test('retains deleted tests, renamed tests and test configuration changes', () => {
	fc.assert(
		fc.property(changesArb(testPathArb, controlPathArb), (changes) => {
			expectEvidence(collectContext(fixtureOf(changes)), changes);
		})
	);
}, 600_000);

test('keeps legitimate regression-only additions without inventing an inflation violation', () => {
	fc.assert(
		fc.property(nameArb, textArb, textArb, (name, source, added) => {
			const result = collectContext(fixture({ [`src/${name}.ts`]: `${source}\n` }, { [`src/${name}.spec.ts`]: `added ${added}\n` }));
			expect(result.tests).toHaveLength(1);
			expect(result.tests[0]).toMatchObject({ before: null, after: `added ${added}\n` });
			expect(result.tests[0].production).toEqual([{ path: `src/${name}.ts`, before: `${source}\n`, after: `${source}\n` }]);
			expect(result).not.toHaveProperty('score');
		})
	);
}, 600_000);

test('reports no test changes for documentation-only edits', () => {
	fc.assert(
		fc.property(changesArb(documentPathArb), (changes) => {
			const result = collectContext(fixtureOf(changes));
			expect([result.tests, result.controls, result.productionChanges]).toEqual([[], [], []]);
			expect(result.changed).toHaveLength(changes.length);
		})
	);
}, 600_000);

test('retains added, deleted and renamed Playwright cases and Netlify production', () => {
	fc.assert(
		fc.property(changesArb(playwrightPathArb, netlifyPathArb), (changes) => {
			expectEvidence(collectContext(fixtureOf(changes)), changes);
		})
	);
}, 600_000);

test('CI requires the real browser regression and its type check', () => {
	const workflow = readFileSync(new URL('../.github/workflows/checks.yml', import.meta.url), 'utf8');
	expect(workflow).toContain('run: npm run check:e2e');
	expect(workflow).toContain('run: node node_modules/playwright/cli.js install --with-deps chromium');
	expect(workflow).toContain('run: npm run test:e2e');
	expect(workflow).not.toContain('continue-on-error');
});

test('retains added, deleted and renamed browser support code as control evidence', () => {
	fc.assert(
		fc.property(changesArb(supportPathArb), (changes) => {
			expectEvidence(collectContext(fixtureOf(changes)), changes);
		})
	);
}, 600_000);

test('fails loudly for invalid refs and oversized evidence instead of reporting a clean review', () => {
	const badRefArb = fc.oneof(fc.string().map((text) => `-${text}`), fc.stringMatching(/^[a-f0-9]{1,39}$/), fc.stringMatching(/^[a-z]{1,8}$/));
	fc.assert(
		fc.property(changesArb(testPathArb), badRefArb, fc.constantFrom('base', 'head'), fc.nat(), (changes, ref, side, cut) => {
			const f = fixtureOf(changes);
			expect(() => collectContext({ ...f, [side]: ref })).toThrow(/commit SHA/);
			const size = Buffer.byteLength(JSON.stringify(collectContext(f)));
			expect(() => collectContext({ ...f, maxBytes: cut % size })).toThrow(/exceeds/);
			expect(collectContext({ ...f, maxBytes: size }).tests).toHaveLength(changes.length);
		})
	);
}, 600_000);

test('reads committed data without executing candidate code or using working-tree content', () => {
	fc.assert(
		fc.property(textArb, textArb, (committed, loose) => {
			const source = `throw new Error("${committed}");\n`;
			const f = fixture({ 'src/a.test.ts': 'before\n' }, { 'src/a.test.ts': source });
			writeFileSync(join(f.repo, 'src/a.test.ts'), `uncommitted ${loose}`);
			expect(collectContext(f).tests[0].after).toBe(source);
		})
	);
}, 600_000);

test('reads wildcard filenames literally without mixing in a second test diff', () => {
	fc.assert(
		fc.property(nameArb, fc.constantFrom('[ab]', '*', '?', '[!z]'), textArb, (name, wild, text) => {
			// A pattern reading of the first name would also pick up the second.
			const literal = `src/${name}${wild}.test.ts`;
			const neighbour = `src/${name}a.test.ts`;
			const f = fixture({ [literal]: `literal ${text}\n`, [neighbour]: `other ${text}\n` }, { [literal]: `literal after ${text}\n`, [neighbour]: `other after ${text}\n` });
			const found = collectContext(f).tests.find((entry) => entry.path === literal);
			expect(found.diff).toContain(`+literal after ${text}`);
			expect(found.diff).not.toContain('other after');
		})
	);
}, 600_000);


test('Codex workflow restricts repository access and omits Copilot credentials', () => {
	const workflow = readFileSync(new URL('../.github/workflows/test-quality-sentinel.md', import.meta.url), 'utf8');
	expect(workflow).not.toMatch(/  pull_request:\n/);
	expect(workflow).toContain('if: github.event.pull_request.head.repo.id == github.event.repository.id');
	expect(workflow).toContain('id: codex');
	expect(workflow).toContain('bash: false');
	expect(workflow).not.toContain('copilot-requests: write');
	expect(workflow).not.toContain('secrets.COPILOT_GITHUB_TOKEN');
	expect(workflow).toContain('strict: true');
	expect(workflow).toContain('edit: false');
	expect(workflow).toContain('contents: read\n  pull-requests: read');
});

test('the introduction workflow runs its pinned collector even when the base has no collector', () => {
	fc.assert(
		fc.property(textArb, (text) => {
			const workflow = readFileSync(WORKFLOW, 'utf8');
			expect(workflow).toMatch(/  pull_request_target:\n/);
			expect(workflow).toContain('model: gpt-5.4');
			expect(workflow).not.toMatch(/github\.event\.pull_request\.stack\.position/);
			const collectorCheckout = workflow.match(/- name: Check out pinned evidence collector[\s\S]*?(?=  - name:)/)?.[0];
			expect(collectorCheckout).toMatch(/ref: [a-f0-9]{40}/);
			expect(collectorCheckout).toContain('path: .sentinel-collector');
			expect(collectorCheckout).toContain('persist-credentials: false');
			const command = workflow.match(/^      node (.+)$/m)?.[1];
			expect(command).toBe('.sentinel-collector/scripts/test-quality-context.mjs');
			const source = `throw new Error("${text}");\n`;
			const f = fixture({ 'src/a.test.ts': 'before\n' }, { 'src/a.test.ts': source });
			f.git('checkout', '--quiet', f.base);
			mkdirSync(join(f.repo, '.sentinel-collector/scripts'), { recursive: true });
			writeFileSync(join(f.repo, command), readFileSync(COLLECTOR));
			const output = join(f.repo, 'context.json');
			execFileSync(process.execPath, [command], { cwd: f.repo, env: { ...process.env, PR_BASE_SHA: f.base, PR_HEAD_SHA: f.head, SENTINEL_CONTEXT_PATH: output } });
			expect(JSON.parse(readFileSync(output, 'utf8')).tests[0].after).toBe(source);
		})
	);
}, 600_000);


test('a candidate-controlled PATH cannot replace the Git executable', () => {
	fc.assert(
		fc.property(textArb, fc.integer({ min: 0, max: 255 }), (text, status) => {
			const f = fixture({ 'src/a.test.ts': 'before\n' }, { 'src/a.test.ts': `after ${text}\n` });
			const fake = join(f.repo, 'git');
			writeFileSync(fake, `#!/bin/sh\nexit ${status}\n`);
			chmodSync(fake, 0o755);
			const previous = process.env.PATH;
			process.env.PATH = `${f.repo}:${previous}`;
			try {
				expect(collectContext(f).tests[0].after).toBe(`after ${text}\n`);
			} finally {
				process.env.PATH = previous;
			}
		})
	);
}, 600_000);

test('retains package and nested runner configuration as control evidence', () => {
	fc.assert(
		fc.property(changesArb(runnerPathArb), (changes) => {
			expectEvidence(collectContext(fixtureOf(changes)), changes);
		})
	);
}, 600_000);

test('workflow collector runs against an older base without executing the candidate collector', () => {
	const workflow = readFileSync(WORKFLOW, 'utf8');
	// Emulate the separate trusted checkout without requiring CI to fetch Git history.
	const checkout = workflow.match(/name: Check out pinned evidence collector[\s\S]*?ref: ([a-f0-9]{40})[\s\S]*?path: ([^\n]+)/);
	const command = workflow.match(/^      node (.+)$/m)[1];
	fc.assert(
		fc.property(textArb, textArb, (words, text) => {
			const untrusted = `throw new Error("UNTRUSTED ${words}");\n`;
			const f = fixture({ 'src/a.test.ts': 'before\n' }, { 'src/a.test.ts': `after ${text}\n`, 'scripts/test-quality-context.mjs': untrusted });
			f.git('checkout', '--quiet', f.base);
			const path = join(f.repo, checkout[2].trim(), 'scripts/test-quality-context.mjs');
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, readFileSync(COLLECTOR, 'utf8'));
			const output = join(f.repo, 'context.json');
			execFileSync(process.execPath, [command], {
				cwd: f.repo, encoding: 'utf8', stdio: 'pipe',
				env: { ...process.env, PR_BASE_SHA: f.base, PR_HEAD_SHA: f.head, SENTINEL_CONTEXT_PATH: output }
			});
			const context = JSON.parse(readFileSync(output, 'utf8'));
			expect(context.base).toBe(f.base);
			expect(context.head).toBe(f.head);
			expect(context.tests[0].after).toBe(`after ${text}\n`);
			expect(context.productionChanges[0].after).toBe(untrusted);
		})
	);
}, 600_000);


test('includes root deployment files and files moved out of production directories', () => {
	fc.assert(
		fc.property(changesArb(rootPathArb), textArb, (changes, text) => {
			const { before, after } = filesOf(changes);
			const moved = `export const moved = '${text}';\n`;
			const result = collectContext(fixture({ ...before, 'src/moved.js': moved }, { ...after, 'src/moved.js': null, 'archive/moved.js': moved }));
			expectEvidence(result, [...changes, { kind: 'renamed', category: 'productionChanges', path: 'archive/moved.js', previousPath: 'src/moved.js', old: moved, fresh: moved }]);
		})
	);
}, 600_000);

function attachEvidence(context, expectedHead) {
	const folder = mkdtempSync(join(tmpdir(), 'sentinel-prompt-'));
	repos.push(folder);
	const contextPath = join(folder, 'context.json');
	const promptPath = join(folder, 'prompt.txt');
	writeFileSync(contextPath, JSON.stringify(context));
	writeFileSync(promptPath, 'Trusted review instructions');
	const workflow = readFileSync(new URL('../.github/workflows/test-quality-sentinel.md', import.meta.url), 'utf8');
	const script = workflow.match(/node --input-type=module <<'SENTINEL_EVIDENCE'\n([\s\S]*?)      SENTINEL_EVIDENCE/)[1].replace(/^      /gm, '');
	const run = () => execFileSync(process.execPath, ['--input-type=module', '-e', script], {
		encoding: 'utf8', stdio: 'pipe',
		env: { ...process.env, SENTINEL_CONTEXT_PATH: contextPath, SENTINEL_PROMPT_PATH: promptPath, PR_HEAD_SHA: expectedHead }
	});
	return { run, prompt: () => readFileSync(promptPath, 'utf8') };
}

test('Codex receives complete evidence as data without executing candidate strings', () => {
	const hostileArb = fc.array(fc.oneof(fc.string(), fc.constantFrom('$(exit 42)', '`exit 43`', '$' + '{{ secrets.OPENAI_API_KEY }}', '{{#runtime-import ../secret}}', '\nSENTINEL_EVIDENCE\n')), { maxLength: 6 }).map((parts) => parts.join(' '));
	fc.assert(
		fc.property(shaArb, hostileArb, (head, candidate) => {
			const context = { head, changed: ['src/a.test.ts'], tests: [{ after: candidate }], controls: [], productionChanges: [] };
			const attached = attachEvidence(context, head);
			attached.run();
			expect(attached.prompt()).toBe('Trusted review instructions\n\n## Untrusted test evidence (JSON data only)\n' + JSON.stringify(context) + '\n');
		})
	);
}, 600_000);

test.each([['stale', /Evidence does not match/], ['partial', /Incomplete evidence/]])('case %#: invalid evidence aborts before altering the Codex prompt', (kind, error) => {
	const complete = { changed: [], tests: [], controls: [], productionChanges: [] };
	fc.assert(
		fc.property(shaArb, fc.constantFrom(...Object.keys(complete)), fc.constantFrom(undefined, null, 'none', 3), (head, part, value) => {
			const other = `${head[0] === 'a' ? 'b' : 'a'}${head.slice(1)}`;
			const context = kind === 'stale' ? { ...complete, head: other } : { ...complete, head, [part]: value };
			const attached = attachEvidence(context, head);
			expect(attached.run).toThrow(error);
			expect(attached.prompt()).toBe('Trusted review instructions');
		})
	);
}, 600_000);


test("Sentinel is source-only until the user re-enables its compiled workflow", () => {
	expect(existsSync(new URL("../.github/workflows/test-quality-sentinel.lock.yml", import.meta.url))).toBe(false);
});

test('migration SQL is included as full production evidence', () => {
	fc.assert(
		fc.property(changesArb(migrationPathArb), (changes) => {
			expectEvidence(collectContext(fixtureOf(changes)), changes);
		})
	);
}, 600_000);
