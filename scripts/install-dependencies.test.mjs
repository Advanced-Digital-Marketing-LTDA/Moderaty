import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import '../src/lib/server/testarbitraries';
import { installDependencies, npmCliPath, runNpmCi } from './install-dependencies.mjs';

vi.mock('node:child_process', async (importOriginal) => {
	const actual = await importOriginal();
	return { ...actual, spawn: vi.fn(actual.spawn), execFileSync: vi.fn(actual.execFileSync) };
});

const root = fileURLToPath(new URL('..', import.meta.url));
const helper = join(root, 'scripts/install-dependencies.mjs');

const preloading = (env, module) => ({ ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --import=${module instanceof URL ? module.href : pathToFileURL(module).href}`.trim() });
const folderNameArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 _#%é-]{0,12}$/);
/** How many bytes of the archive arrive before the connection is cut. */
const cutArb = fc.integer({ min: 1, max: 100 });

/** Serve a locked fixture tarball, optionally interrupting its body before later requests succeed. */
async function fixture(resetCount, { cut = 30, name = 'project' } = {}) {
	const directory = await mkdtemp(join(tmpdir(), 'moderaty-install-'));
	const dependency = { name: 'stream-reset-fixture', version: '1.0.0', scripts: { install: "node -e \"require('node:fs').writeFileSync('lifecycle-ran', 'unsafe')\"" } };
	// This fixed archive contains the metadata above and index.js. Real npm
	// extraction is checked below, so a stale/incorrect fixture fails the test.
	const body = await readFile(new URL('./fixtures/install-dependencies.tgz', import.meta.url));
	let requests = 0;
	const server = createServer((request, response) => {
		if (request.url !== '/fixture.tgz') { response.writeHead(404); response.end(); return; }
		requests++;
		response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
		if (requests <= resetCount) {
			response.write(body.subarray(0, cut));
			setTimeout(() => response.destroy(), 30);
		} else response.end(body);
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const project = join(directory, name);
	await mkdir(join(project, 'scripts'), { recursive: true });
	if (existsSync(helper)) await copyFile(helper, join(project, 'scripts/install-dependencies.mjs'));
	const metadata = { name: 'fixture-project', version: '1.0.0', dependencies: { 'stream-reset-fixture': '1.0.0' }, scripts: { prepare: "node -e \"require('node:fs').writeFileSync('root-lifecycle-ran', 'unsafe')\"" } };
	await writeFile(join(project, 'package.json'), JSON.stringify(metadata));
	await writeFile(join(project, 'package-lock.json'), JSON.stringify({ name: metadata.name, version: metadata.version, lockfileVersion: 3, requires: true, packages: {
		'': metadata,
		'node_modules/stream-reset-fixture': { version: '1.0.0', resolved: `http://127.0.0.1:${server.address().port}/fixture.tgz`, integrity: `sha512-${createHash('sha512').update(body).digest('base64')}`, hasInstallScript: true }
	} }));
	return {
		project,
		dependency,
		get requests() { return requests; },
		env: preloading({ ...process.env, npm_config_cache: join(directory, 'cache'), npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' }, new URL('./fixtures/quick-retries.mjs', import.meta.url)),
		close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); }
	};
}

/** Join the first RUN's continuation lines and remove its BuildKit cache mount without nested regexes. */
function firstRunCommand(dockerfile) {
	const lines = dockerfile.split('\n').map(line => line.trimEnd());
	let index = lines.findIndex(line => line.startsWith('RUN '));
	if (index === -1) throw new Error('Dockerfile has no dependency install RUN');
	const parts = [];
	while (index < lines.length) {
		const line = lines[index++];
		if (!line.endsWith('\\')) {
			parts.push(line);
			return parts.join(' ').slice(4).trim().replace(/^--mount=\S+\s*/, '').trim();
		}
		parts.push(line.slice(0, -1));
	}
	throw new Error('Dockerfile dependency install RUN has an unfinished continuation');
}

/** Execute the repository's actual dependency RUN against an isolated local fixture. */
async function runDockerInstall(context) {
	const command = firstRunCommand(await readFile(join(root, 'Dockerfile'), 'utf8'));
	const [executable, ...args] = command.split(/\s+/);
	if (executable !== 'node' || args.length !== 1 || args[0] !== 'scripts/install-dependencies.mjs') {
		throw new Error('Docker dependency RUN must invoke the Node install helper directly');
	}
	return runNode(context, args);
}

/** Run the actual Node executable with the fixture environment and capture its completed output. */
async function runNode(context, args) {
	let output = '';
	const child = spawn(process.execPath, args, { cwd: context.project, env: context.env, timeout: 30_000 });
	child.stdout.on('data', chunk => output += chunk);
	child.stderr.on('data', chunk => output += chunk);
	const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
	return { code, output };
}

const wordArb = fc.stringMatching(/^[a-z][a-z0-9/.-]{0,12}$/);

test('the install step of a Dockerfile is found however its lines are split, and a missing or cut one is refused', () => {
	const splitArb = fc.array(fc.constantFrom(' ', ' \\\n  ', ' \\  \n\t', '  '), { minLength: 8, maxLength: 8 });
	fc.assert(
		fc.property(fc.array(wordArb, { minLength: 1, maxLength: 6 }), splitArb, fc.boolean(), fc.constantFrom('\n', '\r\n'), ([...words], gaps, mount, newline) => {
			const join = (parts) => parts.map((part, index) => part + (index < parts.length - 1 ? gaps[index] : '')).join('');
			const file = (step) => ['FROM node:24-alpine', step, 'COPY . .', 'RUN node scripts/netlify-migrate.mjs'].join('\n').replaceAll('\n', newline);
			const step = `RUN ${join([...(mount ? ['--mount=type=cache,target=/root/.npm,sharing=locked'] : []), ...words])}`;
			expect(firstRunCommand(file(step)).split(/\s+/)).toEqual(words);
			expect(() => firstRunCommand(`FROM node:24-alpine${newline}${step} \\`)).toThrow('unfinished');
			expect(() => firstRunCommand(`FROM node:24-alpine${newline}COPY ${words.join(' ')}`)).toThrow('no dependency install');
		})
	);
});

test('installs the real fixture when host tar and Unix shell executables are unavailable', async () => {
	const native = await vi.importActual('node:child_process');
	const unavailable = (name) => Object.assign(new Error(`${name} is unavailable on this host`), { code: 'ENOENT' });
	execFileSync.mockClear().mockImplementation(() => { throw unavailable('tar'); });
	spawn.mockImplementation((executable, ...args) => {
		if (executable === '/bin/sh') throw unavailable('/bin/sh');
		return native.spawn(executable, ...args);
	});
	try {
		await fc.assert(
			fc.asyncProperty(folderNameArb, async (name) => {
				const context = await fixture(0, { name });
				try {
					const preload = join(context.project, 'no external tools.mjs');
					await copyFile(new URL('./fixtures/no-external-tools.mjs', import.meta.url), preload);
					context.env = preloading(context.env, preload);
					for (const executable of ['/usr/bin/tar', '/bin/sh']) {
						const probe = await runNode(context, ['--input-type=module', '--eval', 'import { execFileSync } from "node:child_process"; execFileSync(process.argv[1], ["--version"]);', executable]);
						expect(probe.code, probe.output).not.toBe(0);
						expect(probe.output).toContain('external executables unavailable in install fixture');
					}
					const result = await runDockerInstall(context);
					expect(result.code, result.output).toBe(0);
					expect(result.output).toContain('external tools disabled for install-dependencies.mjs');
					expect(result.output).toContain('external tools disabled for npm-cli.js');
					expect(await readFile(join(context.project, 'node_modules/stream-reset-fixture/index.js'), 'utf8')).toBe('module.exports = 42;\n');
					expect(execFileSync).not.toHaveBeenCalled();
				} finally {
					await context.close();
				}
			})
		);
	} finally {
		execFileSync.mockImplementation(native.execFileSync);
		spawn.mockImplementation(native.spawn);
	}
}, 600_000);

test('the npm beside the running Node is used, wherever Node is installed', () => {
	const folderArb = fc.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ._-]{0,10}$/), { minLength: 1, maxLength: 4 });
	fc.assert(
		fc.property(folderArb, fc.constantFrom('linux', 'darwin', 'freebsd'), (folders, platform) => {
			const home = `/${folders.join('/')}`;
			expect(npmCliPath(`${home}/bin/node`, platform)).toBe(`${home}/lib/node_modules/npm/bin/npm-cli.js`);
			const windows = `C:\\${folders.join('\\')}`;
			expect(npmCliPath(`${windows}\\node.exe`, 'win32')).toBe(`${windows}\\node_modules\\npm\\bin\\npm-cli.js`);
		})
	);
	expect(existsSync(npmCliPath())).toBe(true);
});

test('the actual Docker install automatically recovers an interrupted tarball without running lifecycle scripts', async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 2 }), cutArb, async (interruptions, cut) => {
			const context = await fixture(interruptions, { cut });
			try {
				const result = await runDockerInstall(context);
				expect(result.code, result.output).toBe(0);
				expect(context.requests).toBe(interruptions + 1);
				expect(JSON.parse(await readFile(join(context.project, 'node_modules/stream-reset-fixture/package.json'), 'utf8'))).toEqual(context.dependency);
				expect(await readFile(join(context.project, 'node_modules/stream-reset-fixture/index.js'), 'utf8')).toBe('module.exports = 42;\n');
				expect(existsSync(join(context.project, 'root-lifecycle-ran'))).toBe(false);
				expect(existsSync(join(context.project, 'node_modules/stream-reset-fixture/lifecycle-ran'))).toBe(false);
				expect(result.output).toMatch(/ECONNRESET/);
			} finally { await context.close(); }
		})
	);
}, 900_000);

test('a missing lockfile fails immediately without retrying the install', async () => {
	await fc.assert(
		fc.asyncProperty(fc.option(fc.integer({ min: 0, max: 60 }), { nil: 'removed' }), async (kept) => {
			const context = await fixture(0);
			try {
				const lockfile = join(context.project, 'package-lock.json');
				if (kept === 'removed') await rm(lockfile);
				else await writeFile(lockfile, (await readFile(lockfile, 'utf8')).slice(0, kept));
				const result = await runDockerInstall(context);
				expect(result.code).not.toBe(0);
				expect(result.output).toMatch(/npm error code E/);
				expect(result.output).not.toMatch(/retrying|attempt 2/i);
				expect(context.requests).toBe(0);
			} finally { await context.close(); }
		})
	);
}, 600_000);

test('persistent interrupted downloads stop after three complete installs', async () => {
	await fc.assert(
		fc.asyncProperty(cutArb, async (cut) => {
			const context = await fixture(Infinity, { cut });
			try {
				const result = await runDockerInstall(context);
				expect(result.code).not.toBe(0);
				expect(context.requests).toBe(3);
				expect(result.output).toMatch(/blocking the build after attempt 3\/3/);
				expect(result.output).not.toMatch(/attempt 4/);
				expect(existsSync(join(context.project, 'root-lifecycle-ran'))).toBe(false);
			} finally { await context.close(); }
		})
	);
}, 900_000);

const NETWORK_CODES = ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'];
const networkArb = fc.record({ code: fc.integer({ min: 1, max: 255 }), errorCode: fc.constantFrom(...NETWORK_CODES) });
const finalArb = fc.oneof(
	fc.record({ code: fc.integer({ min: 1, max: 255 }), errorCode: fc.option(fc.stringMatching(/^E[A-Z0-9]{2,9}$/).filter((code) => !NETWORK_CODES.includes(code)), { nil: undefined }) }),
	// A process that was stopped or never started is not a network failure, whatever it printed.
	networkArb.map((result) => ({ ...result, code: null, signal: 'SIGTERM' })),
	networkArb.map((result) => ({ ...result, code: null, error: new Error('could not spawn npm') })),
	fc.constantFrom({ code: 0, signal: 'SIGTERM' }, { code: 0, error: new Error('lost the process') })
);

const finalPasses = (result) => result.code === 0 && !result.signal && !result.error;

test('an install is tried again only after a network failure, up to three times and waiting longer each time', async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(networkArb, { maxLength: 5 }), fc.option(finalArb, { nil: { code: 0 } }), async (interrupted, last) => {
			const results = [...interrupted, last];
			const tries = Math.min(results.length, 3);
			const run = vi.fn(async () => results[run.mock.calls.length - 1]);
			const wait = vi.fn(async () => {});
			const log = vi.fn();
			const code = await installDependencies({ run, wait, log });

			expect(run).toHaveBeenCalledTimes(tries);
			const outcome = results[tries - 1];
			const passed = outcome === last && finalPasses(last);
			expect(code === 0).toBe(passed);
			if (outcome.code) expect(code).toBe(outcome.code);

			const waits = wait.mock.calls.map(([delay]) => delay);
			expect(waits).toHaveLength(tries - 1);
			for (const [index, delay] of waits.entries()) expect(delay).toBeGreaterThan(waits[index - 1] ?? 1_000);
			const lines = log.mock.calls.map(([line]) => line);
			const reason = ({ error, signal, errorCode, code: exit }) => error?.message ?? signal ?? errorCode ?? String(exit);
			for (const failure of results.slice(0, tries - 1)) expect(lines.some((line) => line.includes(reason(failure)) && line.includes('retrying'))).toBe(true);
			expect(lines.at(-1).includes('blocking the build')).toBe(!passed);
			if (!passed) expect(lines.at(-1)).toContain(reason(outcome));
		}),
		{ numRuns: 400 }
	);
});

test('the last npm error code is read from output cut anywhere, even after npm has exited', async () => {
	const lineArb = fc.oneof(
		fc.stringMatching(/^E[A-Z0-9]{2,9}$/).map((code) => ({ code, text: `npm error code ${code}` })),
		fc.constantFrom('npm error network', 'npm warn code EOLD', ' npm error code EINDENTED', 'npm error code', 'npm error code E1 E2', '').map((text) => ({ text }))
	);
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.record({ line: lineArb, end: fc.constantFrom('\n', '\r\n') }), { maxLength: 8 }), fc.boolean(), fc.integer({ min: 1, max: 40 }), fc.nat({ max: 20 }),
			fc.constantFrom({ code: 0, signal: null }, { code: 1, signal: null }, { code: null, signal: 'SIGKILL' }), fc.option(fc.constant(new Error('spawn failed')), { nil: undefined }),
			async (lines, closed, size, exitAt, ended, error) => {
				const text = lines.map(({ line, end }, index) => line.text + (index === lines.length - 1 && !closed ? '' : end)).join('');
				const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
				const start = vi.fn().mockReturnValue(child);
				const output = vi.spyOn(process.stderr, 'write').mockReset().mockImplementation(() => true);
				try {
					const result = runNpmCi(start);
					if (error) child.emit('error', error);
					for (let at = 0, chunk = 0; at < text.length; at += size, chunk++) {
						child.stderr.write(text.slice(at, at + size));
						if (chunk === exitAt) child.emit('exit', ended.code, ended.signal);
					}
					child.emit('close', ended.code, ended.signal);
					expect(await result).toEqual({ ...ended, error, errorCode: lines.findLast(({ line }) => line.code)?.line.code });
					expect(output.mock.calls.map(([chunk]) => chunk).join('')).toBe(text);
				} finally {
					output.mockRestore();
				}
				const [executable, [cli, command, ...flags]] = start.mock.calls[0];
				expect([executable, cli, command]).toEqual([process.execPath, npmCliPath(), 'ci']);
				expect(flags).toContain('--ignore-scripts');
				const limits = Object.fromEntries(flags.filter((flag) => flag.startsWith('--fetch-')).map((flag) => flag.split('=')).map(([name, value]) => [name, Number(value)]));
				for (const name of ['--fetch-retries', '--fetch-retry-factor', '--fetch-retry-mintimeout', '--fetch-timeout']) expect(limits[name], name).toBeGreaterThan(0);
				expect(limits['--fetch-retry-maxtimeout']).toBeGreaterThan(limits['--fetch-retry-mintimeout']);
			}
		),
		{ numRuns: 200 }
	);
});
