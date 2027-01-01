import fc from 'fast-check';
import { LibsqlError } from '@libsql/client';
import { DrizzleQueryError } from 'drizzle-orm';
import Stripe from 'stripe';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CronDiagnostics, describeCronFailure, formatCronFailure, sanitizeCronFailure, withDiagnosticOperation } from '../../../scripts/lib/cron-diagnostics.mjs';
import './testarbitraries';

const SECRET = 'test-secret';
const RUN = '11111111-1111-4111-8111-111111111111';
const LABEL = 'auto top-up sweep';
beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

/** Whatever a failure is made of, none of its own text may leave, as a record or as a line. */
function describe(cause: unknown, label = LABEL) {
	const detail = describeCronFailure(cause, label, RUN);
	for (const output of [detail, sanitizeCronFailure(detail), formatCronFailure(detail), sanitizeCronFailure(cause), formatCronFailure(cause)]) expect(JSON.stringify(output)).not.toContain(SECRET);
	return detail;
}

const CODES = { EAI_AGAIN: 'dns', ENOTFOUND: 'dns', SQLITE_BUSY: 'database_busy', SQLITE_LOCKED: 'database_busy', SQLITE_BUSY_SNAPSHOT: 'database_busy', AUTH_ERROR: 'authentication', UNAUTHORIZED: 'authentication', ETIMEDOUT: 'timeout', UND_ERR_BODY_TIMEOUT: 'timeout' };
const WEAK_CODES = { SQLITE_ERROR: 'database', ECONNRESET: 'network', EPIPE: 'network' };
const NAMES = { AbortError: 'timeout', TimeoutError: 'timeout' };
const WEAK_NAMES = { NetworkError: 'network', Error: undefined, TypeError: undefined };
const TEXTS = { 'request deadline exceeded': 'timeout', 'fetch failed': 'network', [`fetch failed ${SECRET}`]: 'network', [`request deadline exceeded ${SECRET}`]: undefined, [SECRET]: undefined };
const pick = <T extends Record<string, string | undefined>>(table: T) => fc.constantFrom(...Object.keys(table));
const causeArb = fc.record({
	code: fc.oneof(pick(CODES), pick(WEAK_CODES), fc.constantFrom(undefined, undefined, undefined, SECRET)),
	name: fc.oneof(pick(NAMES), pick(WEAK_NAMES), fc.constantFrom(undefined, undefined, SECRET)),
	status: fc.constantFrom(undefined, undefined, undefined, 400, 503, 599),
	message: pick(TEXTS)
});
type Cause = typeof causeArb extends fc.Arbitrary<infer T> ? T : never;
/** From the surest sign to the vaguest: a specific code, a timeout name, a response status, then everything else. */
const categoryOf = ({ code, name, status, message }: Cause) =>
	CODES[code as keyof typeof CODES] ?? NAMES[name as keyof typeof NAMES] ?? (status ? 'http' : undefined) ?? (code === 'SQLITE_ERROR' ? 'database' : undefined) ?? WEAK_NAMES[name as keyof typeof WEAK_NAMES] ?? WEAK_CODES[code as keyof typeof WEAK_CODES] ?? TEXTS[message as keyof typeof TEXTS] ?? 'unknown';

test('a failure is classified by its surest sign, and a chain by the deepest cause that says anything, within a fixed depth', () => {
	const phaseArb = fc.constantFrom(undefined, undefined, 'auto_topup.lifetime_candidates', 'auto_topup.charge', 'channel_run', '__proto__', SECRET);
	const chainArb = fc.array(fc.tuple(causeArb, phaseArb), { minLength: 1, maxLength: 12, size: 'max' });
	fc.assert(
		fc.property(chainArb, fc.constantFrom('ends', 'loops', 'ends in text'), (chain, ending) => {
			const errors = chain.map(([cause, diagnosticOperation]) => ({ ...cause, diagnosticOperation, stack: SECRET }) as Record<string, unknown>);
			for (const [index, error] of errors.entries()) error.cause = errors[index + 1] ?? { ends: undefined, loops: errors[0], 'ends in text': SECRET }[ending];

			const detail = describe(errors[0]);

			const read = chain.slice(0, 8);
			const categories = read.map(([cause]) => categoryOf(cause));
			expect(detail.category).toBe(categories.findLast((category) => category !== 'unknown') ?? 'unknown');
			expect(detail.causes.map(({ category }) => category)).toEqual([...categories, ...(ending === 'ends in text' && chain.length < 8 ? ['unknown'] : [])]);
			expect(detail.causeChainTruncated === true).toBe(chain.length > 8 || ending === 'loops' || (ending === 'ends in text' && chain.length === 8));
			const phase = read.map(([, operation]) => operation).findLast((operation) => operation?.startsWith('auto_topup.'));
			expect(detail).toMatchObject({ sweep: 'autoTopupSweepError', operation: phase ?? 'auto_topup', cronRunId: RUN });
			expect(JSON.stringify(detail).length).toBeLessThan(2_000);
		}),
		{ numRuns: 400 }
	);
});

test('the status is the first real error status among the fields that may hold it', () => {
	const fieldArb = fc.oneof(fc.integer({ min: 400, max: 599 }), fc.constantFrom<unknown>(undefined, null, 200, 399, 600, 499.5, Infinity, '500', `500 ${SECRET}`, {}));
	fc.assert(
		fc.property(fieldArb, fieldArb, fieldArb, fieldArb, fc.option(fc.integer({ min: 300, max: 699 }), { nil: undefined }), (httpStatus, status, statusCode, response, text) => {
			const message = text === undefined ? SECRET : `OpenAI request failed: ${text} ${SECRET}`;
			const valid = [httpStatus, status, statusCode, response, text].find((value) => typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600);
			expect(describe({ httpStatus, status, statusCode, response: { status: response, headers: { authorization: SECRET } }, message }).httpStatus).toBe(valid);
		}),
		{ numRuns: 300 }
	);
});

test('the service and provider come from the failure, then from its wrappers, then from the work that failed', () => {
	const PROVIDERS = { turso: 'database', stripe: 'payments', openai: 'ai', google: undefined };
	const sources = {
		turso: () => new LibsqlError(SECRET, 'SERVER_ERROR'),
		stripe: () => new Stripe.errors.StripeAPIError({ message: SECRET, statusCode: 500 } as never),
		openai: () => new Error(`OpenAI moderation failed: 500 ${SECRET}`),
		google: () => Object.assign(new Error(SECRET), { provider: 'google', service: SECRET })
	};
	const sourceArb = fc.option(fc.constantFrom(...(Object.keys(sources) as (keyof typeof sources)[])), { freq: 3 });
	const contextArb = fc.constantFrom({ label: 'hosted welcome email sweep', service: 'mail', provider: undefined }, { label: 'stripe deletion outbox retry', service: 'payments', provider: 'stripe' }, { label: 'no such sweep', service: 'cron', provider: undefined }, { label: 'constructor', service: 'cron', provider: undefined });
	fc.assert(
		fc.property(sourceArb, sourceArb, contextArb, (outer, inner, context) => {
			// The deepest classified cause is the failure; without one it is the innermost.
			const wrap = (source: typeof outer, cause?: unknown) => Object.assign(source ? sources[source]() : new Error(SECRET), cause ? { cause } : {});
			const detail = describe(wrap(outer, wrap(inner)), context.label);
			const classified = (source: typeof outer) => source !== null && source !== 'google';
			const order = classified(inner) || !classified(outer) ? [inner, outer] : [outer, inner];
			const provider = order.find((source) => source !== null);
			const service = order.map((source) => source && PROVIDERS[source]).find(Boolean);
			expect(detail).toMatchObject({ provider: provider ?? context.provider, service: service ?? context.service });
		})
	);
});

test('a database error is found under its query wrapper, without the query', () => {
	fc.assert(
		fc.property(pick(CODES), (code) => {
			const cause = new DrizzleQueryError(`select ${SECRET}`, [SECRET], new TypeError('fetch failed', { cause: Object.assign(new Error(SECRET), { code, syscall: 'getaddrinfo' }) }));
			const detail = describe(cause);
			expect(detail).toMatchObject({ category: CODES[code as keyof typeof CODES], code, syscall: 'getaddrinfo' });
			expect(detail.causes.map(({ name }) => name)).toEqual(['Error', 'TypeError', 'Error']);
		})
	);
});

test('a hostile or shapeless failure is described as unknown and nothing in it gets out', () => {
	const hostile = () => { throw new Error(SECRET); };
	const fields = ['code', 'name', 'type', 'syscall', 'provider', 'service', 'diagnosticOperation', 'status', 'message', 'params', 'body'];
	const valueArb = fc.constantFrom<unknown>(SECRET, '__proto__', 'constructor', 'toString', Object('EAI_AGAIN'), Object(500), { toString: hostile }, null);
	const causeArb = fc.oneof(
		fc.constantFrom<unknown>(undefined, null, 42, SECRET, Symbol(SECRET)),
		fc.dictionary(fc.constantFrom(...fields), valueArb),
		fc.constantFrom(...fields, 'cause').map((name) => Object.defineProperty({}, name, { get: hostile })),
		fc.constant(new Proxy({}, { get: hostile, getPrototypeOf: hostile, ownKeys: hostile }))
	);
	fc.assert(
		fc.property(causeArb, fc.constantFrom(LABEL, '__proto__', SECRET), (cause, label) => {
			const detail = describe(cause, label);
			expect(detail).toMatchObject({ category: 'unknown', cronRunId: RUN, ...(label === LABEL ? { service: 'billing', operation: 'auto_topup' } : { service: 'cron', operation: 'cron_request' }) });
			expect([detail.code, detail.syscall, detail.httpStatus, detail.provider]).toEqual([undefined, undefined, undefined, undefined]);
		}),
		{ numRuns: 300 }
	);
	expect(describeCronFailure(new Error(), LABEL, SECRET).cronRunId).toBeUndefined();
});

test('a record survives the trip to the scheduler, which drops any field it does not recognize', () => {
	const tamperArb = fc.constantFrom({}, { code: SECRET }, { cronRunId: SECRET }, { operation: SECRET }, { sweep: SECRET }, { category: SECRET }, { causes: SECRET }, { causes: [{ name: SECRET }] }, { causeChainTruncated: SECRET });
	fc.assert(
		fc.property(fc.array(causeArb, { minLength: 1, maxLength: 10, size: 'max' }), fc.constantFrom(LABEL, 'reply recheck', 'lease release'), tamperArb, (chain, label, tamper) => {
			const cause = chain.reduceRight<unknown>((inner, outer) => ({ ...outer, cause: inner }), undefined);
			const detail = describe(cause, label);
			const received = JSON.parse(JSON.stringify(detail));
			const { causes, ...fields } = sanitizeCronFailure(received);
			const { causes: sent, ...original } = detail;
			expect(fields).toEqual(original);
			expect(causes.map(({ name, code, httpStatus }) => [name, code, httpStatus])).toEqual(sent.map(({ name, code, httpStatus }) => [name, code, httpStatus]));
			const line = formatCronFailure(received);
			expect(line.split(' ')[0]).toBe(detail.category);
			const printed = Object.fromEntries(line.split(' ').slice(1).map((part) => part.split('=')));
			const { code, syscall, httpStatus, provider, service, operation } = detail;
			expect(printed).toEqual(JSON.parse(JSON.stringify({ code, syscall, httpStatus: httpStatus?.toString(), provider, service, operation, run: RUN, causes: sent.map((item) => item.code ?? item.name ?? 'unknown').join('>'), causeChainTruncated: detail.causeChainTruncated?.toString() })));
			for (const output of [sanitizeCronFailure({ ...received, ...tamper }), formatCronFailure({ ...received, ...tamper })]) expect(JSON.stringify(output)).not.toContain(SECRET);
		})
	);
	expect(sanitizeCronFailure({ causes: Array.from({ length: 30 }, () => ({})) }).causes).toHaveLength(8);
	expect(describe(new Error(SECRET), 'reply recheck')).toMatchObject({ sweep: 'replySweepError', operation: 'reply_recheck', service: 'youtube' });
});

test('naming a phase changes neither the work, its result, nor the original error', async () => {
	await fc.assert(
		fc.asyncProperty(fc.anything(), fc.boolean(), async (value, fails) => {
			const run = vi.fn(async () => { if (fails) throw value; return value; });
			const outcome = await withDiagnosticOperation('auto_topup.price_lookup', run).then((result) => ({ result }), (error) => ({ error }));
			expect(run).toHaveBeenCalledTimes(1);
			if (!fails) expect('result' in outcome && Object.is(outcome.result, value)).toBe(true);
			else {
				const { error } = outcome as { error: Error };
				expect(Object.is(error.cause, value)).toBe(true);
				expect(describeCronFailure(error, LABEL, RUN).operation).toBe('auto_topup.price_lookup');
			}
		})
	);
});

test('a run logs every failure but returns only the first twenty, giving up the last place to a stuck lease', () => {
	const runArb = fc.record({ label: fc.constantFrom('channel run', 'feedback digest'), code: pick(CODES) });
	const reportArb = fc.record({ label: fc.constantFrom('channel run', 'feedback digest', 'lease release'), code: pick(CODES) });
	fc.assert(
		// Half the runs fill every place before a lease can get stuck, which chance alone rarely does.
		fc.property(fc.array(runArb, { maxLength: 21, size: 'max' }), fc.boolean(), fc.array(reportArb, { maxLength: 6 }), (runs, full, rest) => {
			const reports = [...(full ? Array.from({ length: 20 }, (_, index) => runs[index] ?? { label: 'channel run', code: 'ETIMEDOUT' }) : runs), ...rest];
			vi.mocked(console.error).mockClear();
			const diagnostics = new CronDiagnostics();
			const snapshots: [unknown[], string][] = [[diagnostics.failures, '[]']];
			const all = reports.map(({ label, code }) => {
				const summary = diagnostics.report(label, { code, message: SECRET });
				const detail = describeCronFailure({ code }, label, diagnostics.cronRunId);
				expect(summary).toBe(formatCronFailure(detail));
				snapshots.push([diagnostics.failures, JSON.stringify(diagnostics.failures)]);
				return detail;
			});
			const released = all.findIndex(({ operation }) => operation === 'lease_release');
			expect(diagnostics.failures).toEqual(released >= 20 ? [...all.slice(0, 19), all[released]] : all.slice(0, 20));
			for (const [snapshot, was] of snapshots) expect(JSON.stringify(snapshot)).toBe(was);
			expect(vi.mocked(console.error).mock.calls.map(([label, line]) => [typeof label, JSON.parse(line)])).toEqual(all.map((detail) => ['string', JSON.parse(JSON.stringify(detail))]));
		})
	);
	expect(new CronDiagnostics().cronRunId).not.toBe(new CronDiagnostics().cronRunId);
});
