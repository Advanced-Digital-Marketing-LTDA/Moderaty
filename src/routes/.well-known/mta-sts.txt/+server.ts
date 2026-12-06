import type { RequestHandler } from '@sveltejs/kit';
import { MTA_STS_POLICY } from '$lib/server/mtaSts';

export const prerender = false;

export const GET: RequestHandler = () =>
	new Response(MTA_STS_POLICY, {
		headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' }
	});
