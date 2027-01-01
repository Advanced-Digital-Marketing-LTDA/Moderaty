import * as fc from 'fast-check';
import { render } from 'svelte/server';
import { expect, test } from 'vitest';

import { DEMO_CHANNEL_TITLE, DEMO_COMMENTS, demoDashboardData, demoQueueData } from '$lib/server/demo/fixtures';
import DashboardPage from './dashboard/+page.svelte';
import QueuePage from './channel/queue/+page.svelte';

const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

test('at any time the real dashboard and queue pages show the demo channel and every held comment', () => {
	const held = DEMO_COMMENTS.filter((comment) => comment.status === 'pending');
	expect(held.length).toBeGreaterThan(0);
	fc.assert(
		fc.property(fc.integer({ min: Date.UTC(2000, 0), max: Date.UTC(2100, 0) }), (now) => {
			const dashboard = render(DashboardPage, { props: { data: demoDashboardData(now) } as never }).body;
			expect(dashboard).toContain(DEMO_CHANNEL_TITLE);
			const queue = render(QueuePage, { props: { data: demoQueueData(now), form: null } as never }).body;
			for (const comment of held) expect(queue).toContain(escaped(comment.text));
			for (const comment of DEMO_COMMENTS) if (comment.status !== 'pending') expect(queue).not.toContain(escaped(comment.text));
		}),
		{ numRuns: 100 }
	);
});
