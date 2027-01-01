import fc from 'fast-check';
import { DrizzleQueryError } from 'drizzle-orm';
import { expect, test } from 'vitest';
import './testarbitraries';
import { WelcomePreparationError, welcomeFailureCategory } from './welcomeDiagnostics';

const UNKNOWN = 'unexpected_preparation_or_persistence';
const CODES: Record<string, string> = {
	SQLITE_BUSY: 'database_busy',
	SQLITE_LOCKED: 'database_busy',
	UNAUTHORIZED: 'database_authentication',
	AUTH_ERROR: 'database_authentication',
	SQLITE_ERROR: 'database_schema_or_query'
};

test('a failure is filed under what broke, up to four wrappers deep, without repeating any of its text', () => {
	const wrapper = fc.constantFrom<(cause: Error) => Error>(
		(cause) => new DrizzleQueryError('SELECT private FROM users', ['private@example.com'], cause),
		(cause) => new Error('private context', { cause })
	);
	const code = fc.oneof(fc.constantFrom(...Object.keys(CODES)), fc.string(), fc.constantFrom<unknown>(undefined, 5));
	fc.assert(
		fc.property(code, fc.array(wrapper, { maxLength: 7 }), (code, wrappers) => {
			const driver: Error = Object.assign(new Error('private driver message'), { code });
			const category = wrappers.length < 5 && typeof code === 'string' && Object.hasOwn(CODES, code) ? CODES[code] : UNKNOWN;
			expect(welcomeFailureCategory(wrappers.reduce((cause, wrap) => wrap(cause), driver))).toBe(category);
		})
	);
});

test('a preparation failure keeps its own category, and anything else is unknown, even a loop of causes', () => {
	fc.assert(
		fc.property(fc.constantFrom('configuration', 'invalid_membership'), fc.oneof(fc.string(), fc.constantFrom(null, undefined, 0, {})), (category, other) => {
			const error = new WelcomePreparationError(category);
			expect(error.message).toContain(category);
			expect(welcomeFailureCategory(error)).toBe(category);
			expect(welcomeFailureCategory(other)).toBe(UNKNOWN);
			const loop = new Error('private context', { cause: other });
			loop.cause = new Error('private context', { cause: loop });
			expect(welcomeFailureCategory(loop)).toBe(UNKNOWN);
		})
	);
});
