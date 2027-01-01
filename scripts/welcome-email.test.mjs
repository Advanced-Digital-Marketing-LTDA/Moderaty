import { DrizzleQueryError } from 'drizzle-orm';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import '../src/lib/server/testarbitraries';
import { runScript } from './test-fixtures/run-script.mjs';
import { parseWelcomeArgs, welcomeOperationDiagnostic } from './welcome-email.mjs';

const CONFIRM = '--confirm-enqueue';
const userArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,30}$/);
const limitArb = fc.integer({ min: 1, max: 25 });
/** The options of a valid enqueue, in any order. */
const enqueueArb = fc
	.record({ limit: limitArb, after: fc.option(userArb, { nil: null }), order: fc.array(fc.nat(), { minLength: 3, maxLength: 3 }) })
	.map(({ limit, after, order }) => {
		const flags = [`--limit=${limit}`, CONFIRM, ...(after === null ? [] : [`--after=${after}`])];
		return { limit, after, flags: flags.map((flag, index) => [order[index], flag]).sort(([a], [b]) => a - b).map(([, flag]) => flag) };
	});
const readOnlyArb = fc.constantFrom('preview', 'status');

test('sign-ups are queued only for a confirmed batch of 1 to 25, wherever it starts', () => {
	expect(parseWelcomeArgs([])).toEqual({ command: 'preview' });
	fc.assert(
		fc.property(enqueueArb, readOnlyArb, ({ limit, after, flags }, command) => {
			expect(parseWelcomeArgs(['enqueue', ...flags])).toEqual({ command: 'enqueue', limit, afterUserId: after });
			expect(parseWelcomeArgs([command])).toEqual({ command });
		})
	);
});

const badArgsArb = fc.oneof(
	// A valid batch that lost a part, repeats one or gained something unknown.
	enqueueArb.map(({ flags }) => ['enqueue', ...flags.filter((flag) => flag !== CONFIRM)]),
	enqueueArb.map(({ flags }) => ['enqueue', ...flags.filter((flag) => !flag.startsWith('--limit'))]),
	fc.tuple(enqueueArb, fc.nat()).map(([{ flags }, at]) => ['enqueue', ...flags, flags[at % flags.length]]),
	fc.tuple(enqueueArb, limitArb).map(([{ flags }, limit]) => ['enqueue', ...flags, `--limit=${limit}`]),
	fc.tuple(enqueueArb, fc.constantFrom('--force', '--after=', '--after=a b', '--after=a;b', `${CONFIRM}=no`, '25', 'x--limit=2', '--afterwards=me')).map(([{ flags }, extra]) => ['enqueue', ...flags.filter((flag) => !flag.startsWith('--after')), extra]),
	fc.oneof(fc.integer({ min: 26, max: 10_000 }), fc.constantFrom('0', '', '-1', '1.5', '2e1', '5x', 'all', ' 5')).map((limit) => ['enqueue', `--limit=${limit}`, CONFIRM]),
	// Options on a command that only reads, and commands that do not exist.
	fc.tuple(readOnlyArb, enqueueArb).map(([command, { flags }]) => [command, ...flags]),
	fc.tuple(fc.stringMatching(/^[a-z]{1,10}$/).filter((command) => !['preview', 'status', 'enqueue'].includes(command)), fc.constantFrom([], [CONFIRM])).map(([command, flags]) => [command, ...flags])
);

test('any other command line is refused', () => {
	fc.assert(
		fc.property(badArgsArb, (args) => {
			expect(() => parseWelcomeArgs(args)).toThrow();
		}),
		{ numRuns: 400 }
	);
});

test('a refused command line ends with a failure that says why and sends nothing', async () => {
	await fc.assert(
		fc.asyncProperty(badArgsArb, async (args) => {
			const result = await runScript('welcome-email', { args });
			expect(result.code).toBe(1);
			expect(result.stdout).toBe('');
			expect(() => parseWelcomeArgs(args)).toThrow(result.stderr.trim().split('performed by this command. ')[1]);
		}),
		{ numRuns: 100 }
	);
});

const SECRET = 'private-value';
const causeOf = (message, code) => Object.assign(new Error(message), code ? { code } : {});
/** Driver failures the operator can act on, with what the advice must name. */
const KNOWN = [
	{ names: 'migrations', build: (noun) => causeOf(`no such ${noun}: welcome_emails; ${SECRET}`, 'SQLITE_ERROR') },
	{ names: 'busy', build: () => causeOf(SECRET, 'SQLITE_BUSY') },
	{ names: 'busy', build: () => causeOf(SECRET, 'SQLITE_LOCKED') },
	{ names: 'credentials', build: () => causeOf(SECRET, 'UNAUTHORIZED') },
	{ names: 'credentials', build: () => causeOf(SECRET, 'AUTH_ERROR') }
];
const wrappersArb = fc.array(
	fc.constantFrom(
		(cause) => new DrizzleQueryError(`select ${SECRET} where email = ?`, [SECRET], cause),
		(cause) => new Error(`wrapped ${SECRET}`, { cause })
	),
	{ maxLength: 4 }
);
const wrap = (wrappers, cause) => wrappers.reduce((inner, wrapper) => wrapper(inner), cause);
const unknownArb = fc.oneof(
	fc.constantFrom('SERVER_ERROR', 'SQLITE_ERROR', undefined).map((code) => causeOf(`https://account:${SECRET}@example.invalid`, code)),
	fc.constantFrom(null, undefined, SECRET, { message: `no such table ${SECRET}` })
);

test('a failed operation names what to fix, however deep the driver buried it, and never repeats the query or its values', () => {
	const general = welcomeOperationDiagnostic(new Error('x'));
	expect(general.trim()).not.toBe('');
	fc.assert(
		fc.property(fc.constantFrom(...KNOWN), fc.constantFrom('table', 'column', 'TABLE'), wrappersArb, unknownArb, ({ names, build }, noun, wrappers, unknown) => {
			const advice = welcomeOperationDiagnostic(wrap(wrappers, build(noun)));
			expect(advice).toContain(names);
			expect(advice).not.toBe(general);
			expect(advice).toBe(welcomeOperationDiagnostic(build(noun)));
			expect(welcomeOperationDiagnostic(wrap(wrappers, unknown))).toBe(general);
			for (const text of [advice, general]) expect(text).not.toContain(SECRET);
		})
	);
});

test('the cause nearest to the driver decides the advice', () => {
	fc.assert(
		fc.property(fc.constantFrom(...KNOWN), fc.constantFrom(...KNOWN), (outer, inner) => {
			const cause = inner.build('table');
			expect(welcomeOperationDiagnostic(Object.assign(outer.build('table'), { cause }))).toBe(welcomeOperationDiagnostic(cause));
		})
	);
});

test('causes that refer back to each other still end in an answer', () => {
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 6 }), (size) => {
			const errors = Array.from({ length: size }, () => new Error(SECRET));
			errors.forEach((error, index) => {
				error.cause = errors[(index + 1) % size];
			});
			expect(welcomeOperationDiagnostic(errors[0])).toBe(welcomeOperationDiagnostic(new Error('x')));
		})
	);
});

test('a setting that is missing or wrong is named as the app reports it', () => {
	const settings = [
		'MODERATY_DEPLOYMENT must be official-hosted or self-hosted', 'Welcome backfill requires official-hosted deployment',
		'Welcome status requires official-hosted deployment', 'TURSO_DATABASE_URL is required',
		'TURSO_AUTH_TOKEN is required for remote databases', 'Welcome backfill limit must be 1–25'
	];
	fc.assert(
		fc.property(fc.constantFrom(...settings), (message) => {
			expect(welcomeOperationDiagnostic(new Error(message))).toBe(message);
			expect(welcomeOperationDiagnostic(new Error(`${message} ${SECRET}`))).not.toContain(SECRET);
		})
	);
});
