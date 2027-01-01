import './testdb';
import './testarbitraries';
import fc from 'fast-check';
import nodemailer from 'nodemailer';
import { expect, test } from 'vitest';

import { parseContactForm } from './contact';
import { isBareAddress } from './protonMail';

/** The parts between the dots. A domain part starts with a letter, so the domain never reads as an IP address. */
const addressArb = fc.record({
	name: fc.array(fc.stringMatching(/^[a-z0-9]([a-z0-9'-]{0,5}[a-z0-9])?$/), { minLength: 1, maxLength: 4 }),
	domain: fc.array(fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/), { minLength: 2, maxLength: 4 })
});
const addressOf = ({ name, domain }: { name: string[]; domain: string[] }) => `${name.join('.')}@${domain.join('.')}`;

function submit(email: string) {
	const form = new FormData();
	form.set('name', 'Ann');
	form.set('email', email);
	form.set('opt_in', 'on');
	return parseContactForm(form);
}

test('accepts an address with any number of parts, and the mail library sends to that same address', async () => {
	const transport = nodemailer.createTransport({ jsonTransport: true });
	await fc.assert(
		fc.asyncProperty(addressArb.map(addressOf), async (email) => {
			expect(isBareAddress(email)).toBe(true);
			expect(submit(email)).toMatchObject({ ok: true, email });
			const { envelope } = await transport.sendMail({ from: 'sender@example.com', to: email, text: 'hi' });
			expect(envelope.to).toEqual([email]);
		})
	);
});

test('refuses the same address once a dot has nothing beside it', () => {
	fc.assert(
		fc.property(addressArb, fc.constantFrom('name' as const, 'domain' as const), fc.nat(), fc.integer({ min: 1, max: 3 }), (address, side, at, extra) => {
			const parts = address[side];
			const gap = at % (parts.length + 1);
			const email = addressOf({ ...address, [side]: [...parts.slice(0, gap), ...Array(extra).fill(''), ...parts.slice(gap)] });
			expect(isBareAddress(email), email).toBe(false);
			expect(submit(email), email).toMatchObject({ ok: false, email });
		})
	);
});
