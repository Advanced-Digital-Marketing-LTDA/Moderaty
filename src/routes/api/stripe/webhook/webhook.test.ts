import fc from 'fast-check';
import { beforeEach, expect, test, vi } from 'vitest';

import '$lib/server/testarbitraries';

const mocks = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	constructEvent: vi.fn(),
	handleStripeEvent: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({ env: mocks.env }));
vi.mock('$lib/server/stripe/webhooks', () => ({ handleStripeEvent: mocks.handleStripeEvent }));
vi.mock('$lib/server/stripe/client', () => ({
	getStripe: () => {
		// Like the real client, building it without a key throws.
		if (!mocks.env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is not configured');
		return { webhooks: { constructEvent: mocks.constructEvent } };
	}
}));

import { POST } from './+server';

beforeEach(() => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

const secretArb = fc.option(fc.stringMatching(/^[a-z_0-9]{1,12}$/), { nil: undefined });

test('only a configured, signed delivery reaches the handler, verbatim; setup faults are 500, bad signatures 400, handler faults 500', async () => {
	await fc.assert(
		fc.asyncProperty(secretArb, secretArb, fc.option(fc.stringMatching(/^t=[0-9]{1,6},v1=[a-f0-9]{8}$/), { nil: null }), fc.string(), fc.boolean(), fc.boolean(), async (webhookSecret, apiKey, signature, body, genuine, handled) => {
			mocks.env.STRIPE_WEBHOOK_SECRET = webhookSecret;
			mocks.env.STRIPE_SECRET_KEY = apiKey;
			const event = { id: 'evt_1', type: 'x.y', body };
			mocks.constructEvent.mockReset().mockImplementation(() => {
				if (!genuine) throw new Error('no matching signature');
				return event;
			});
			mocks.handleStripeEvent.mockReset().mockImplementation(async () => {
				if (!handled) throw new Error('boom');
				return true;
			});
			const request = new Request('https://app.example/api/stripe/webhook', { method: 'POST', headers: signature ? { 'stripe-signature': signature } : {}, body });
			const status = await Promise.resolve(POST({ request } as never)).then(
				(response) => response.status,
				(failure: { status: number }) => failure.status
			);
			const configured = Boolean(webhookSecret && apiKey);
			const verified = configured && signature !== null && genuine;
			expect(status).toBe(!configured ? 500 : !verified ? 400 : handled ? 200 : 500);
			if (configured && signature) expect(mocks.constructEvent).toHaveBeenCalledWith(await new Response(new TextEncoder().encode(body)).text(), signature, webhookSecret);
			else expect(mocks.constructEvent).not.toHaveBeenCalled();
			if (verified) expect(mocks.handleStripeEvent).toHaveBeenCalledWith(event);
			else expect(mocks.handleStripeEvent).not.toHaveBeenCalled();
		}),
		{ numRuns: 200 }
	);
});
