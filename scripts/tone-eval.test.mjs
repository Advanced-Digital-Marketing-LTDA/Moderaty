import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';

import { loadEnvIfPresent } from './tone-eval.mjs';

const dirs = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	delete process.env.TONE_EVAL_TEST_A;
	delete process.env.TONE_EVAL_TEST_B;
});

function envDir(contents) {
	const dir = mkdtempSync(join(tmpdir(), 'tone-eval-'));
	dirs.push(dir);
	if (contents !== undefined) writeFileSync(join(dir, '.env'), contents);
	return dir;
}

test('a missing .env is not an error when the key comes from the environment', () => {
	// PR #24 review: the harness must run in CI/shell setups that inject secrets
	// via env vars only — .env is optional, never required.
	expect(loadEnvIfPresent(envDir())).toBe(false);
});

test('.env values strip unquoted inline comments, keep quoted #, and trim whitespace', () => {
	// PR #24 review: naive parsing used to swallow trailing comments into the
	// API key; use Node's built-in parser semantics instead.
	const dir = envDir('TONE_EVAL_TEST_A=sk-plain # trailing note\nTONE_EVAL_TEST_B="sk-quoted # keep"  \n');

	expect(loadEnvIfPresent(dir)).toBe(true);
	expect(process.env.TONE_EVAL_TEST_A).toBe('sk-plain');
	expect(process.env.TONE_EVAL_TEST_B).toBe('sk-quoted # keep');
});
