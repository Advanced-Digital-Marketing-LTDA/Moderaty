const TITLE_OPEN = /<title[\s>]/g;

/**
 * Pages must carry exactly one `<title>` in `<head>`; an inline SVG `<title>`
 * in the body is an accessible name, not the document title. The root layout
 * renders the default and Svelte keeps only the deepest route's title, so a
 * document with no title or with several is a defect: fail the response
 * loudly instead of serving it.
 */
export function assertSingleTitle(html: string): string {
	const headEnd = html.indexOf('</head>');
	if (headEnd === -1) throw new Error('Rendered document has no </head>; cannot check its <title>.');
	const count = html.slice(0, headEnd).match(TITLE_OPEN)?.length ?? 0;
	if (count !== 1) {
		throw new Error(`Rendered document has ${count} <title> elements; each page must have exactly one.`);
	}
	return html;
}
