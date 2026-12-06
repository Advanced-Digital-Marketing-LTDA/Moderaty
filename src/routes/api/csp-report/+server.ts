import { json, type RequestHandler } from '@sveltejs/kit';
import {
	CSP_REPORT_CONTENT_TYPES,
	CSP_REPORT_MAX_BYTES,
	CspReportError,
	createReportLogger,
	parseCspReports,
	readBodyWithin
} from '$lib/server/cspReport';

export const prerender = false;

const record = createReportLogger(30, (line) => console.warn(line));

/** Receives the report-only CSP's violation reports (CSP_REPORT_PATH). */
export const POST: RequestHandler = async ({ request }) => {
	const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
	if (!CSP_REPORT_CONTENT_TYPES.includes(contentType)) {
		return json({ message: 'unsupported report content type' }, { status: 415 });
	}
	if (Number(request.headers.get('content-length') ?? 0) > CSP_REPORT_MAX_BYTES) {
		return json({ message: 'report too large' }, { status: 413 });
	}
	const text = await readBodyWithin(request, CSP_REPORT_MAX_BYTES);
	if (text === null) return json({ message: 'report too large' }, { status: 413 });
	try {
		const { violations, skipped } = parseCspReports(contentType, text);
		for (const violation of violations) record({ type: 'csp_violation', ...violation });
		if (skipped > 0) record({ type: 'csp_report_items_skipped', count: skipped });
	} catch (cause) {
		if (!(cause instanceof CspReportError)) throw cause;
		record({ type: 'csp_report_rejected', reason: cause.message });
		return json({ message: 'malformed report' }, { status: 400 });
	}
	return new Response(null, { status: 204 });
};
