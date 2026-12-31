import fc from 'fast-check';
import { expect, test } from 'vitest';
import '$lib/server/testarbitraries';
import { createFakeYoutube, modelRemote } from './fake-youtube';

const ROUTES = ['GET /commentThreads', 'GET /comments', 'POST /comments/setModerationStatus', 'DELETE /comments', 'GET /channels', 'GET /videos'];
const methodArb = fc.constantFrom('GET', 'POST', 'DELETE', 'PUT');
const pathArb = fc.constantFrom('/commentThreads', '/comments', '/comments/setModerationStatus', '/channels', '/videos', '/playlists');

// A fake that answered a wrong URL would let a test pass against a request YouTube would reject.
test('only the YouTube host, prefix, method and path are answered; anything else is recorded and fails', async () => {
	await fc.assert(
		fc.asyncProperty(fc.constantFrom('www.googleapis.com', 'example.invalid'), fc.constantFrom('/youtube/v3', ''), methodArb, pathArb, fc.boolean(), async (host, prefix, method, path, asRequest) => {
			const youtube = createFakeYoutube();
			const url = `https://${host}${prefix}${path}`;
			const send = asRequest ? youtube.fetch(new Request(url, { method }), { method }) : youtube.fetch(url, { method });
			const routed = host === 'www.googleapis.com' && prefix !== '' && ROUTES.includes(`${method} ${path}`);
			if (routed) {
				expect((await send).ok).toBe(true);
				expect([youtube.requests.length, youtube.unrouted]).toEqual([1, []]);
			} else {
				await expect(send).rejects.toThrow('unrouted YouTube request');
				expect([youtube.requests.length, youtube.unrouted]).toEqual([0, [`${method} ${prefix}${path}`]]);
			}
		}),
		{ numRuns: 200 }
	);
});

test('the remembered comment shows the last accepted state, and a ban stays once made', async () => {
	const writeArb = fc.record({ moderationStatus: fc.constantFrom('published', 'heldForReview', 'rejected'), banAuthor: fc.boolean() });
	await fc.assert(
		fc.asyncProperty(fc.array(writeArb, { minLength: 1, maxLength: 5 }), async (sent) => {
			const youtube = createFakeYoutube();
			const remote = modelRemote(youtube, [['c0', 'published']]);
			for (const { moderationStatus, banAuthor } of sent) {
				const params = new URLSearchParams({ id: 'c0', moderationStatus, banAuthor: String(banAuthor) });
				await youtube.fetch(`https://www.googleapis.com/youtube/v3/comments/setModerationStatus?${params}`, { method: 'POST' });
			}
			expect(remote.comments.get('c0')).toEqual({ state: sent.at(-1)!.moderationStatus, banned: sent.some(({ banAuthor }) => banAuthor) });
		})
	);
});
