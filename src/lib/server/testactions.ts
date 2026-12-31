import type { SessionUser } from './session';
import { TEST_OWNER, testDb } from './testdb';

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
