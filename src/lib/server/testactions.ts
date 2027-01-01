import fc from 'fast-check';
import { expect } from 'vitest';
import { HISTORY_MONTH_PRESETS } from '$lib/historyWindow';
import type { SessionUser } from './session';
import { DAY_MS, TEST_OWNER, testDb } from './testdb';

/** One value per field; a list posts the field repeatedly and null leaves it out. */
export type Fields = Record<string, string | string[] | null>;

export interface ActionReply {
	status?: number;
	data?: Record<string, unknown>;
	[key: string]: unknown;
}

/** Submits a form action the way the browser does and returns what the page gets back. */
export async function submit(action: unknown, { id = '', fields = {}, user = TEST_OWNER }: { id?: string; fields?: Fields; user?: SessionUser | null }): Promise<ActionReply> {
	const form = new FormData();
	for (const [name, value] of Object.entries(fields)) for (const item of value === null ? [] : [value].flat()) form.append(name, item);
	const request = new Request('http://localhost/', { method: 'POST', body: form });
	return (action as (event: unknown) => Promise<ActionReply>)({ params: { id }, request, locals: { user } });
}

/** Every row of the given tables: equal snapshots mean that nothing was written. */
export async function snapshot(tables: string[]): Promise<Record<string, Record<string, unknown>[]>> {
	const rows: Record<string, Record<string, unknown>[]> = {};
	for (const table of tables) rows[table] = (await testDb().client.execute(`SELECT * FROM ${table}`)).rows.map((row) => ({ ...row }));
	return rows;
}

export const presetArb = fc.constantFrom(...HISTORY_MONTH_PRESETS);
/** Windows the pages never offer. */
export const badMonthsArb = fc.oneof(fc.constantFrom('', '0', '2', '7', '25', 'x', '3.0', 'All'), fc.integer({ min: 25 }).map(String));
export const isPreset = (months: string | null) => HISTORY_MONTH_PRESETS.some((preset) => String(preset) === months);

/** The window starts the given months before a moment the call was running; all time starts at the epoch. */
export function expectWindowStart(boundary: string, months: number | 'all', from: number, to: number): void {
	const span = months === 'all' ? 0 : months * 30 * DAY_MS;
	expect(Date.parse(boundary) + span).toBeGreaterThanOrEqual(months === 'all' ? 0 : from);
	expect(Date.parse(boundary) + span).toBeLessThanOrEqual(months === 'all' ? 0 : to);
}
