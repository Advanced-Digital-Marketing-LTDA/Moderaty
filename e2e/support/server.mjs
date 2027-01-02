// Test-only launcher: no production route or authentication bypass is added.
import { createServer, loadEnv } from 'vite';
import { sveltekit } from '@sveltejs/kit/vite';
import appOptions from '../../sveltekit.options.js';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { authorChannels, banKeyword, channelId, commentPage, otherChannelId } from './youtube-fixtures.mjs';
import { createMigratedDb } from './migrated-db.mjs';

if (!process.send || !process.env.MODERATY_E2E_DIRECTORY) throw new Error('Launch only through the Playwright fixture');
const root = process.cwd();
// Vite and SvelteKit load dotenv independently. Disable Vite dotenv and
// point SvelteKit at a fresh, empty directory, preserving the app config.
const isolatedEnvDirectory = join(resolve(process.env.MODERATY_E2E_DIRECTORY), 'empty-env');
await mkdir(isolatedEnvDirectory);
const databaseUrl = `file:${join(resolve(process.env.MODERATY_E2E_DIRECTORY), 'disposable.db')}`;
const syntheticEnv = {
	TURSO_DATABASE_URL: databaseUrl, DRY_RUN: 'false', MODERATY_DEPLOYMENT: 'self-hosted',
	// The public pages build canonical URLs from APP_URL; it is never fetched.
	APP_URL: 'https://moderaty.invalid',
	ENCRYPTION_KEY: randomBytes(32).toString('hex'),
	GOOGLE_CLIENT_ID: 'synthetic-client', GOOGLE_CLIENT_SECRET: randomBytes(32).toString('hex'),
	OPENAI_API_KEY: `synthetic-${randomBytes(32).toString('hex')}`
};
// The dev server builds its env with vite.loadEnv(mode, env.dir, ''), which merges
// process.env over the dotenv files in env.dir, so the synthetic values reach the
// app through process.env while the isolated env.dir stays empty.
Object.assign(process.env, syntheticEnv);

const requests = [];
const blockedRequests = [];
const allComments = () => [channelId, otherChannelId].flatMap(id => commentPage(id).items.map(item => item.snippet.topLevelComment));
// Replace only the external HTTP boundary. Real YouTube parsing, allowlist
// reads, rules, transactions and enforcement all execute unchanged.
globalThis.fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
	requests.push({ url: url.href, method });
	if (url.href === 'https://oauth2.googleapis.com/token' && method === 'POST') {
		return Response.json({ access_token: 'synthetic-access-token', expires_in: 3600 });
	}
	if (url.origin === 'https://www.googleapis.com' && method === 'GET') {
		if (url.pathname === '/youtube/v3/commentThreads' && url.searchParams.get('allThreadsRelatedToChannelId') === channelId) {
			return Response.json(commentPage());
		}
		if (url.pathname === '/youtube/v3/channels' && url.searchParams.get('part') === 'snippet') {
			const ids = url.searchParams.get('id')?.split(',') ?? [];
			return Response.json({items:authorChannels.items.filter(item => ids.includes(item.id))});
		}
		if (url.pathname === '/youtube/v3/comments' && url.searchParams.get('part') === 'snippet') {
			const ids = url.searchParams.get('id')?.split(',') ?? [];
			return Response.json({items:allComments().filter(item => ids.includes(item.id))});
		}
		if (url.pathname === '/youtube/v3/channels' && url.searchParams.get('part') === 'id' && url.searchParams.get('forHandle')) {
			const handle = url.searchParams.get('forHandle').replace(/^@/, '').toLowerCase();
			return Response.json({ items: authorChannels.items.filter((item) => item.snippet.customUrl.slice(1).toLowerCase() === handle).map(({ id }) => ({ id })) });
		}
		if (url.pathname === '/youtube/v3/commentThreads' && url.searchParams.get('allThreadsRelatedToChannelId') === otherChannelId) {
			return Response.json(commentPage(otherChannelId));
		}
	}
	if (url.origin === 'https://www.googleapis.com' && url.pathname === '/youtube/v3/comments/setModerationStatus' && method === 'POST') {
		const ids = (url.searchParams.get('id') ?? '').split(',');
		const known = allComments().map(comment => comment.id);
		if (ids.length && ids.every(id => known.includes(id))) {
			return new Response(null, { status: 204 });
		}
	}
	blockedRequests.push({ url: url.href, method });
	throw new Error(`E2E blocked unexpected external request: ${method} ${url.origin}${url.pathname}`);
};

const client = await createMigratedDb(databaseUrl);
const journal = JSON.parse(await readFile(join(root, 'drizzle/meta/_journal.json'), 'utf8'));
const applied = await client.execute('SELECT COUNT(*) AS n FROM __drizzle_migrations');
if (Number(applied.rows[0].n) !== journal.entries.length) throw new Error('Disposable database migration verification failed');
client.close();

const vite = await createServer({
	configFile: false,
	envDir: false,
	// node_modules is a link to the checkout's, so the default cache there would be shared by every test server running at once.
	cacheDir: join(resolve(process.env.MODERATY_E2E_DIRECTORY), 'vite-cache'),
	plugins: [sveltekit({ ...appOptions, env: { dir: isolatedEnvDirectory } })],
	server: {
		fs: { allow: [root, await realpath(join(root, 'src')), await realpath(join(root, 'node_modules'))] },
		host: '127.0.0.1', port: 0, strictPort: false,
		watch: { ignored: ['**/reports/**'] }
	}
});
await vite.listen();
// Kit 3 reads dotenv files from the env directory in the SvelteKit setup plugin's
// resolved options. The poison names are undeclared in src/env.ts, so they cannot
// be observed through $env/dynamic/private; check that directory itself instead,
// so the leak check covers exactly what the app reads.
const setupPlugin = vite.config.plugins.find((plugin) => plugin.name === 'vite-plugin-sveltekit-setup');
if (!setupPlugin) throw new Error('E2E cannot find the SvelteKit setup plugin');
const appEnvDirectory = resolve(setupPlugin.api.options.env.dir);
const leaksProjectDotenv = (directory) => {
	const loaded = loadEnv(vite.config.mode, directory, '');
	return Boolean(loaded.MODERATY_DOTENV_POISON || loaded.VITE_MODERATY_DOTENV_POISON);
};
const envDirIsolated = appEnvDirectory === resolve(isolatedEnvDirectory);
const leaked = leaksProjectDotenv(appEnvDirectory);
if (!envDirIsolated || leaked) {
	throw new Error(`E2E dotenv isolation failed (envDirIsolated=${envDirIsolated}, leaked=${leaked})`);
}
// Self-test: the project root holds the poisoned .env, so the same check must see it.
// If pointing the app at that directory would pass, the leak check cannot fail.
if (!leaksProjectDotenv(root)) {
	throw new Error('E2E isolation self-test failed: the project .env poison is not visible, so the leak check cannot fail');
}
// What the app resolves must be the launcher's disposable database, and no credential the
// launcher does not set may be present: a shell export or dotenv leak would show up here.
const { env: privateEnv } = await vite.ssrLoadModule('$env/dynamic/private');
if (privateEnv.TURSO_DATABASE_URL !== databaseUrl) throw new Error('E2E app does not resolve the disposable database');
const unexpectedCredentials = ['TURSO_AUTH_TOKEN', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'CRON_SECRET', 'PROTON_SMTP_TOKEN'].filter((name) => privateEnv[name] !== undefined);
if (unexpectedCredentials.length > 0) throw new Error(`E2E app sees credentials the launcher did not set: ${unexpectedCredentials.join(', ')}`);
const { db } = await vite.ssrLoadModule('/src/lib/server/db/index.ts');
const schema = await vite.ssrLoadModule('/src/lib/server/db/schema.ts');
const { encrypt } = await vite.ssrLoadModule('/src/lib/server/crypto.ts');
const { createSession } = await vite.ssrLoadModule('/src/lib/server/session.ts');
const { LEGAL_VERSION, CONSENT_CHECKBOX_TEXT } = await vite.ssrLoadModule('/src/lib/server/legal.ts');
// One customer: an owner with their own organization, channel and ban rule.
async function seedCustomer(userId, orgId, ownChannelId) {
	await db.insert(schema.users).values({ id: userId, googleSub: `${userId}-sub`, email: `${userId}@example.invalid`, displayName: userId });
	await db.insert(schema.organizations).values({ id: orgId, name: orgId, personalFor: userId });
	await db.insert(schema.memberships).values({ userId, orgId, role: 'owner' });
	await db.insert(schema.consents).values({ userId, docVersion: LEGAL_VERSION, checkboxText: CONSENT_CHECKBOX_TEXT, ip: '127.0.0.1', userAgent: 'synthetic-playwright' });
	await db.insert(schema.channels).values({ id: ownChannelId, userId, orgId, title: 'Synthetic Channel', refreshTokenEnc: encrypt('synthetic-refresh-token'), toneLevel: 1 });
	await db.insert(schema.rules).values({ channelId: ownChannelId, type: 'keyword', pattern: banKeyword, action: 'ban' });
	return createSession(userId, db, orgId);
}
const session = await seedCustomer('synthetic-owner', 'synthetic-org', channelId);
const otherSession = await seedCustomer('synthetic-other-owner', 'synthetic-other-org', otherChannelId);

async function snapshot() {
	return {
		handles: await db.select().from(schema.channelAllowedHandles).all(),
		comments: await db.select().from(schema.comments).all(),
		actions: await db.select().from(schema.moderationActions).all(),
		audits: await db.select().from(schema.auditLog).all(),
		requests, blockedRequests
	};
}
let running = false;
process.on('message', async message => {
	try {
		if (message.command === 'state') {
			process.send({ id: message.id, value: await snapshot() });
		} else if (message.command === 'run') {
			if (running) throw new Error('Concurrent fixture run refused');
			running = true;
			try {
				const { runChannel } = await vite.ssrLoadModule('/src/lib/server/pipeline/run.ts');
				const result = await runChannel(message.channelId ?? channelId, { maxPages: 1 });
				process.send({ id: message.id, value: { result, ...await snapshot() } });
			} finally { running = false; }
		} else throw new Error('Unknown fixture command');
	} catch (error) {
		process.send({ id: message.id, error: error instanceof Error ? error.stack : String(error) });
	}
});
const address = vite.httpServer.address();
if (!address || typeof address === 'string') throw new Error('No loopback server address');
process.send({ ready: true, baseURL: `http://127.0.0.1:${address.port}`, token: session.token, channelId, otherToken: otherSession.token, otherChannelId });
process.on('SIGTERM', async () => { await vite.close(); process.exit(0); });
