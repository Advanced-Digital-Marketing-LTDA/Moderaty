// The deploy gate runs here with its three steps replaced by recorders, so
// each test sees which steps ran, in which order, and what the build did next.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { runScript, temporaryFolders } from './test-fixtures/run-script.mjs';

const folder = temporaryFolders('netlify-migrate');
const STEPS = ['preflight', 'migrate', 'verify'];
const recorders = folder();
for (const step of STEPS) {
	writeFileSync(join(recorders, `${step}.cjs`), `require('node:fs').appendFileSync(process.env.GATE_LOG, '${step}\\n');
if (process.env.GATE_FAIL === '${step}') { console.error('cause of ${step}'); process.exit(Number(process.env.GATE_EXIT)); }`);
}

async function gate({ context, url = 'https://db.example', token = 'test-token', failing, exit = 1, hooks = '1' }) {
	const log = join(folder(), 'steps.log');
	const { CONTEXT: _context, ...inherited } = process.env;
	const run = await runScript('netlify-migrate', {
		env: {
			...inherited, GATE_LOG: log, GATE_FAIL: failing ?? '', GATE_EXIT: String(exit), MODERATY_MIGRATE_TEST_HOOKS: hooks,
			...Object.fromEntries(STEPS.map((step) => [`MODERATY_${step.toUpperCase()}_BIN`, join(recorders, `${step}.cjs`)])),
			CONTEXT: context, TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: token
		}
	});
	return { ...run, steps: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}

// An unset or unknown context migrates: only a preview build runs code nobody reviewed.
const migratingArb = fc.oneof(fc.constantFrom(undefined, 'production', 'branch-deploy'), fc.stringMatching(/^[a-z-]{1,12}$/).filter((name) => name !== 'deploy-preview'));
const credentialsArb = fc.constantFrom({ url: 'https://db.example' }, { url: 'libsql://db.example' }, { url: 'file:./local.db', token: '' });

test('every build except a preview checks the database, migrates it and verifies it, in that order', async () => {
	await fc.assert(
		fc.asyncProperty(migratingArb, credentialsArb, async (context, credentials) => {
			const run = await gate({ context, ...credentials });
			expect(run, run.output).toMatchObject({ code: 0, steps: STEPS, stderr: '' });
			expect(run.stdout).toContain('proceeding');
		}),
		{ numRuns: 100 }
	);
}, 50_000);

test('a preview build never touches a database and still passes, with or without credentials', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom(...STEPS), fc.constantFrom({}, { url: '', token: '' }), async (failing, credentials) => {
			const run = await gate({ context: 'deploy-preview', failing, ...credentials });
			expect(run, run.output).toMatchObject({ code: 0, steps: [] });
			expect(run.stdout).toMatch(/skipping/i);
		}),
		{ numRuns: 100 }
	);
});

test('a failing step stops the build there, with its own exit code and reason', async () => {
	await fc.assert(
		fc.asyncProperty(migratingArb, fc.constantFrom(...STEPS), fc.integer({ min: 1, max: 125 }), async (context, failing, exit) => {
			const run = await gate({ context, failing, exit });
			expect(run).toMatchObject({ code: exit, steps: STEPS.slice(0, STEPS.indexOf(failing) + 1) });
			for (const text of [`cause of ${failing}`, `db:${failing} failed`, `exit ${exit}`, 'blocking the deploy']) expect(run.stderr).toContain(text);
			expect(run.stdout).not.toContain('proceeding');
		}),
		{ numRuns: 100 }
	);
}, 40_000);

test('missing credentials stop the build before any step and name what is missing', async () => {
	await fc.assert(
		fc.asyncProperty(migratingArb, fc.constantFrom('https', 'libsql'), fc.boolean(), async (context, scheme, hasUrl) => {
			const run = await gate({ context, url: hasUrl ? `${scheme}://db.example` : '', token: '' });
			expect(run).toMatchObject({ code: 1, steps: [] });
			expect(run.stderr).toContain(`${hasUrl ? 'TURSO_AUTH_TOKEN' : 'TURSO_DATABASE_URL'} is not set`);
			expect(run.stderr).toContain('blocking the deploy');
		}),
		{ numRuns: 100 }
	);
});

test('outside the test suite the steps cannot be replaced: the real ones run and say so', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('', '0', 'true'), async (hooks) => {
			const run = await gate({ context: 'production', hooks, url: `file:${join(folder(), 'missing-folder/x.db')}`, token: '' });
			expect(run).toMatchObject({ code: 1, steps: [] });
			for (const step of STEPS) expect(run.stderr).toContain(`ignoring MODERATY_${step.toUpperCase()}_BIN`);
			expect(run.stderr).toContain('db:preflight failed');
		}),
		{ numRuns: 100 }
	);
}, 50_000);
