// What the two Google OAuth route suites (channel connect and sign-in) share.

import fc from 'fast-check';

export const appUrlArb = fc.constantFrom('http://localhost:5173', 'https://moderaty.example', 'https://staging.moderaty.example');
export const textArb = fc.string({ minLength: 1, maxLength: 20 });
export const pendingArb = fc.uniqueArray(textArb, { maxLength: 5 });
export const secretArb = fc.stringMatching(/^secret-[a-z0-9]{12}$/);

export function configureOauth(env: Record<string, string | undefined>, appUrl: string | undefined, clientId: string | undefined) {
	Object.assign(env, {
		GOOGLE_CLIENT_ID: clientId,
		GOOGLE_CLIENT_SECRET: 'client-secret',
		APP_URL: appUrl,
		ENCRYPTION_KEY: 'test-encryption-key'
	});
}

export type Outcome = { status: number; location?: string; body?: { message: string } };

/** The routes end by throwing: a redirect on success, an HTTP error otherwise. */
export async function outcome(run: () => unknown): Promise<Outcome> {
	try {
		await run();
	} catch (thrown) {
		return thrown as Outcome;
	}
	throw new Error('the route neither redirected nor failed');
}
