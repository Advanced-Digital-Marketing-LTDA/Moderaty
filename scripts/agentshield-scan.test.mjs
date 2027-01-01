import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { exclusionReason, scan } from './agentshield-scan.mjs';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

const roots = [];
function fixture(file, content) {
	const root = mkdtempSync(join(tmpdir(), 'agentshield-test-'));
	roots.push(root);
	const path = join(root, file);
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, content);
	return root;
}
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

const hashArb = fc.stringMatching(/^[A-Za-z0-9/+]{86}$/).map((digits) => `${digits}==`);
const finding = { id: 'secrets-azure-key-1', severity: 'critical', file: 'package-lock.json', line: 1 };

test('an unexpected scanner exit without stderr fails with its exit code', () => {
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 255 }).map((code) => (code === 2 ? 256 : code)), fc.stringMatching(/^[a-z]{1,12}$/), (status, words) => {
			spawnSync.mockReturnValueOnce({ status, stderr: '' });
			expect(() => scan()).toThrow(`AgentShield failed: exit ${status}`);
			spawnSync.mockReturnValueOnce({ status, stderr: words });
			expect(() => scan()).toThrow(`AgentShield failed: ${words}`);
			spawnSync.mockReturnValueOnce({ status: null, signal: `SIG${words}`, stderr: '' });
			expect(() => scan()).toThrow(`AgentShield failed: SIG${words}`);
			spawnSync.mockReturnValueOnce({ status, error: new Error(words), stderr: 'other' });
			expect(() => scan()).toThrow(`AgentShield failed: ${words}`);
		})
	);
});

test('excludes only the matched npm integrity hash, retaining key findings elsewhere', () => {
	fc.assert(
		fc.property(hashArb, hashArb.map((other) => `x${other.slice(1)}`), fc.nat({ max: 20 }), (hash, other, before) => {
			const root = fixture('package-lock.json', `${'{\n'.repeat(before)}  "integrity": "sha512-${hash}",\n  "azureKey": "${hash}"`);
			const found = { ...finding, line: before + 1, fix: { before: hash } };
			expect(exclusionReason(found, root)).toBe('npm SHA-512 integrity hash');
			expect(exclusionReason({ ...found, line: before + 2 }, root)).toBeNull();
			expect(exclusionReason({ ...found, fix: { before: other === hash ? `${other}y` : other } }, root)).toBeNull();
			expect(exclusionReason({ ...found, id: 'secrets-other' }, root)).toBeNull();
			// A line that holds more than the integrity entry may hold a key too.
			writeFileSync(join(root, 'package-lock.json'), `${'{\n'.repeat(before)}  "integrity": "sha512-${hash}", "azureKey": "${hash}"`);
			expect(exclusionReason(found, root)).toBeNull();
		})
	);
});

test('excludes generated Stryker copies, retaining findings in source tests', () => {
	fc.assert(
		fc.property(fc.stringMatching(/^[a-z]{1,8}(\/[a-z]{1,8}){0,3}\.(ts|json|md)$/), fc.stringMatching(/^[a-z]{1,8}(-[a-z]{1,8}){0,3}$/), (file, id) => {
			const found = { ...finding, id, file: `.stryker-tmp/${file}` };
			expect(exclusionReason(found, '/nowhere')).toBe('generated Stryker sandbox');
			for (const kept of [`src/${file}`, `src/.stryker-tmp/${file}`, `src/tmp/${file}`]) expect(exclusionReason({ ...found, file: kept }, '/nowhere')).toBeNull();
		})
	);
});

test('extension recommendations are not agent settings; executable configuration stays visible', () => {
	const file = '.vscode/extensions.json';
	const listArb = fc.array(fc.stringMatching(/^[a-z]{1,8}\.[a-z-]{1,8}$/), { maxLength: 4 });
	const configArb = fc.record({ recommendations: listArb, unwantedRecommendations: listArb }, { requiredKeys: [] });
	const addedArb = fc.oneof(
		fc.record({ key: fc.constantFrom('hooks', 'permissions', 'mcpServers'), value: fc.constantFrom({}, [], 'run') }),
		fc.record({ key: fc.constantFrom('recommendations', 'unwantedRecommendations'), value: fc.constantFrom({}, 'run', [1], [{}]) })
	);
	fc.assert(
		fc.property(configArb, addedArb, fc.constantFrom('permissions-no-block', 'hooks-no-pretooluse'), (config, { key, value }, id) => {
			const root = fixture(file, JSON.stringify(config));
			const warning = { id, severity: 'medium', file };
			expect(exclusionReason(warning, root)).toBe('VS Code extension recommendations');
			expect(exclusionReason({ ...warning, id: 'secrets-other' }, root)).toBeNull();
			writeFileSync(join(root, file), JSON.stringify({ ...config, [key]: value }));
			expect(exclusionReason(warning, root)).toBeNull();
		})
	);
});

test('Codex-disabled vendor hooks omit only missing-hook policy suggestions', () => {
	const manifest = '.agents/superpowers/.codex-plugin/plugin.json';
	fc.assert(
		fc.property(
			fc.constantFrom('.agents/superpowers/hooks/hooks.json', '.agents/superpowers/hooks/hooks-cursor.json'),
			fc.constantFrom('hooks-no-pretooluse', 'hooks-no-stop-hooks'),
			fc.constantFrom('PreToolUse', 'PostToolUse', 'Stop', 'SessionStart'),
			fc.stringMatching(/^[a-z]{1,8}$/),
			(file, id, event, word) => {
				const root = fixture(manifest, '{"hooks":{}}');
				const warning = { id, file };
				expect(exclusionReason(warning, root)).toBe('vendor hooks explicitly disabled for Codex');
				expect(exclusionReason({ ...warning, id: `hooks-${word}` }, root)).toBeNull();
				expect(exclusionReason({ ...warning, file: `.agents/${word}/hooks/hooks.json` }, root)).toBeNull();
				writeFileSync(join(root, manifest), JSON.stringify({ hooks: { [event]: [] } }));
				expect(exclusionReason(warning, root)).toBeNull();
			}
		)
	);
});

test('the approved AgentShield repository command uses the exact locked dependency', () => {
	const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
	expect(manifest.scripts['scan:agents']).toBe('node scripts/agentshield-scan.mjs');
	expect(manifest.devDependencies['ecc-agentshield']).toBe('1.6.0');
	expect(lock.packages['node_modules/ecc-agentshield'].version).toBe('1.6.0');
});
