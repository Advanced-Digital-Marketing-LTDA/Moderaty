import { test as base } from '@playwright/test';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { forkIsolated } from './isolated-child.mjs';
import { createMigratedDb } from './migrated-db.mjs';

const SOURCES = ['src', 'static', 'drizzle', 'node_modules', 'package.json', 'sveltekit.options.js', 'vite.config.ts', 'tsconfig.json'];

async function freePort() {
	const server = createServer().listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('No loopback port address');
	server.close();
	await once(server, 'close');
	return address.port;
}

async function waitUntilServing(url: string, stopped: () => string | undefined) {
	for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
		const reason = stopped();
		if (reason !== undefined) throw new Error(`The built site stopped before serving\n${reason}`);
		const response = await fetch(url).catch(() => null);
		if (response?.ok) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`The built site did not serve ${url} in time`);
}

/** One running copy of the production build. */
export type Server = { url: string; output(): string };

/** Builds outside the checkout, so no dotenv file reaches the build and no output is left behind. */
async function build(directory: string) {
	const project = join(directory, 'project');
	await mkdir(project);
	for (const name of SOURCES) await symlink(join(process.cwd(), name), join(project, name));
	await promisify(execFile)(process.execPath, [join(project, 'node_modules/vite/bin/vite.js'), 'build'], {
		cwd: project, env: { PATH: process.env.PATH, TMPDIR: directory, NODE_ENV: 'production', MODERATY_ADAPTER: 'node' }, maxBuffer: 64 * 1024 * 1024
	});
	return project;
}

/**
 * The production build, as the Docker image serves it. The dev server sends
 * styles and scripts differently, so load behavior can only be tested here.
 * `serve` starts another copy of that build with its own settings.
 */
export const test = base.extend<object, { serve: (settings?: Record<string, string>) => Promise<Server>; site: string }>({
	serve: [
		async ({}, use) => {
			const directory = await mkdtemp(join(tmpdir(), 'moderaty-built-site-'));
			const running: (() => Promise<void>)[] = [];
			try {
				const project = await build(directory);
				await use(async (settings = {}) => {
					const port = await freePort();
					const databaseUrl = `file:${join(directory, `disposable-${port}.db`)}`;
					(await createMigratedDb(databaseUrl)).close();
					const child = forkIsolated(join(project, 'build/index.js'), {
						cwd: project,
						env: { PATH: process.env.PATH, TMPDIR: directory, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), TURSO_DATABASE_URL: databaseUrl, APP_URL: 'https://moderaty.invalid', ...settings },
						stdio: ['ignore', 'pipe', 'pipe', 'ipc']
					});
					let output = '';
					let stopped = false;
					child.stdout?.on('data', (chunk) => { output += String(chunk); });
					child.stderr?.on('data', (chunk) => { output += String(chunk); });
					child.on('exit', () => { stopped = true; });
					running.push(async () => {
						if (stopped) return;
						const exited = once(child, 'exit');
						child.kill('SIGKILL');
						await exited;
					});
					const url = `http://127.0.0.1:${port}`;
					await waitUntilServing(`${url}/sitemap.xml`, () => (stopped ? output : undefined));
					return { url, output: () => output };
				});
			} finally {
				await Promise.all(running.map((stop) => stop()));
				await rm(directory, { recursive: true, force: true });
			}
		},
		{ scope: 'worker', timeout: 240_000 }
	],
	site: [
		async ({ serve }, use) => {
			await use((await serve()).url);
		},
		{ scope: 'worker' }
	]
});
export { expect } from '@playwright/test';
